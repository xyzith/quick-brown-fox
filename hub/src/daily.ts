import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	DAILY_KEEP,
	type DailyPart,
	type DailyPlan,
	type DailyRecord,
	type DailyResult,
	type DailySettings,
	type DailyTestFrame,
	dailyPlannable,
	isSessionId,
	nextDailyAt,
	parseDailySettings,
	type RunnerId,
	type TestPlace,
	ticketRef,
} from "@fox/shared";
import { listRepos, type RepoSource } from "./repos.ts";

export class DailyError extends Error {}

/**
 * A suite that ran: it exited 0 or reported counts (else it never got
 * going), and was not killed at the time limit (partial counts).
 */
const ranSuite = (p: DailyPart) =>
	!p.timedOut && (p.ok || p.pass + p.fail + p.skip > 0);

/**
 * The daily full test's settings and records (FOX-70), in the hub's SQLite
 * file (its own connection, like RunnerStore). Only the newest DAILY_KEEP
 * records of each repo are kept.
 */
export class DailyStore {
	readonly #db: DatabaseSync;

	constructor(path: string) {
		if (path !== ":memory:") {
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			chmodSync(dirname(path), 0o700);
		}
		this.#db = new DatabaseSync(path);
		this.#db.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE IF NOT EXISTS daily_settings (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				runner TEXT NOT NULL,
				time TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS daily_runs (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				repo TEXT NOT NULL,
				commit_id TEXT NOT NULL,
				at TEXT NOT NULL,
				runner TEXT NOT NULL,
				result TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS daily_plans (
				run INTEGER PRIMARY KEY,
				session TEXT NOT NULL,
				closed INTEGER NOT NULL DEFAULT 0,
				ticket INTEGER
			);
		`);
	}

	close() {
		this.#db.close();
	}

	/** Undefined until the owner saved them once: no daily test then. */
	settings(): DailySettings | undefined {
		const r = this.#db
			.prepare("SELECT runner, time FROM daily_settings WHERE id = 1")
			.get() as { runner: string; time: string } | undefined;
		const s = r && parseDailySettings(r);
		return typeof s === "object" ? s : undefined;
	}

	/** Throws DailyError with the reason (English) for a bad value. */
	/** Saves the settings; `known`: is that a runner (FOX-106: any of them). */
	setSettings(
		v: unknown,
		known: (id: RunnerId) => boolean = () => true,
	): DailySettings {
		const s = parseDailySettings(v);
		if (typeof s === "string") throw new DailyError(s);
		if (!known(s.runner))
			throw new DailyError(`No such runner: ${s.runner.slice(0, 40)}`);
		this.#db
			.prepare(
				"INSERT INTO daily_settings (id, runner, time) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET runner = excluded.runner, time = excluded.time",
			)
			.run(s.runner, s.time);
		return s;
	}

	/** Stores a record (`at`: ISO, hub clock) and drops all but its repo's newest DAILY_KEEP. */
	add(
		r: DailyResult & { at: string; skipped?: string },
		runner: RunnerId,
	): DailyRecord {
		const { repo, commit, at, unit, e2e, skipped, cloud } = r;
		const { lastInsertRowid } = this.#db
			.prepare(
				"INSERT INTO daily_runs (repo, commit_id, at, runner, result) VALUES (?, ?, ?, ?, ?)",
			)
			.run(
				repo,
				commit,
				at,
				runner,
				JSON.stringify({ unit, e2e, skipped, cloud }),
			);
		this.#db
			.prepare(
				"DELETE FROM daily_runs WHERE repo = ? AND id NOT IN (SELECT id FROM daily_runs WHERE repo = ? ORDER BY id DESC LIMIT ?)",
			)
			.run(repo, repo, DAILY_KEEP);
		this.#db.exec(
			"DELETE FROM daily_plans WHERE run NOT IN (SELECT id FROM daily_runs)",
		);
		return {
			id: Number(lastInsertRowid),
			repo,
			commit,
			at,
			runner,
			unit,
			e2e,
			...(skipped && { skipped }),
			...(cloud && { cloud }),
		};
	}

	/** Newest first. */
	list(): DailyRecord[] {
		const rows = this.#db
			.prepare(
				"SELECT id, repo, commit_id, at, runner, result, session, closed, ticket FROM daily_runs LEFT JOIN daily_plans ON run = id ORDER BY id DESC",
			)
			.all() as {
			id: number;
			repo: string;
			commit_id: string;
			at: string;
			runner: RunnerId;
			result: string;
			session: string | null;
			closed: number | null;
			ticket: number | null;
		}[];
		return rows.map((r) => ({
			id: Number(r.id),
			repo: r.repo,
			commit: r.commit_id,
			at: r.at,
			runner: r.runner,
			...(JSON.parse(r.result) as Pick<
				DailyRecord,
				"unit" | "e2e" | "skipped" | "cloud"
			>),
			...(r.session !== null && {
				plan: {
					session: r.session,
					...(r.closed && { closed: true as const }),
					...(r.ticket !== null && { ticket: Number(r.ticket) }),
				} satisfies DailyPlan,
			}),
		}));
	}

	/**
	 * Make draft (FOX-245): the owner started planner `session` for record
	 * `id`. Refused for a record with nothing to fix, one that became a ticket
	 * or one another planner still plans; the same session again is a no-op.
	 */
	plan(id: number, session: unknown): DailyRecord {
		if (!isSessionId(session))
			throw new DailyError("session must be a session id");
		const r = this.list().find((x) => x.id === id);
		if (!r) throw new DailyError(`No daily test record ${id}`);
		const { plan } = r;
		if (plan?.session === session) return r;
		if (!dailyPlannable(r))
			throw new DailyError("This daily test has no failure to plan");
		if (plan?.ticket !== undefined)
			throw new DailyError(
				`This failure is already ticket ${ticketRef(plan.ticket)}`,
			);
		if (plan && !plan.closed)
			throw new DailyError(
				`This failure is already being planned in ${plan.session}`,
			);
		this.#db
			.prepare(
				"INSERT OR REPLACE INTO daily_plans (run, session) VALUES (?, ?)",
			)
			.run(id, session);
		return { ...r, plan: { session } };
	}

	/** Planner `session` recorded draft `ticket`: its first one is the record's ticket. */
	drafted(session: string, ticket: number) {
		this.#db
			.prepare(
				"UPDATE daily_plans SET ticket = ?, closed = 0 WHERE session = ? AND ticket IS NULL",
			)
			.run(ticket, session);
	}

	/** Planner `session` was closed: without a draft, its record can be planned again. */
	plannerClosed(session: string) {
		this.#db
			.prepare(
				"UPDATE daily_plans SET closed = 1 WHERE session = ? AND ticket IS NULL",
			)
			.run(session);
	}

	/**
	 * The commit main was last tested at for `repo` by `runner`: its newest
	 * record from that runner whose suites both ran. A run that could not
	 * (fetch, setup or timeout: no counts) or another runner's run does not
	 * count, so the next day tries again even if main has not moved.
	 */
	last(repo: string, runner: RunnerId): string | undefined {
		return this.list().find(
			(r) =>
				r.repo === repo &&
				r.runner === runner &&
				!r.skipped &&
				ranSuite(r.unit) &&
				ranSuite(r.e2e),
		)?.commit;
	}
}

export interface DailyTimerOptions {
	store: DailyStore;
	repos: RepoSource;
	/** Whether that runner is online now and not preparing to shut down (FOX-262). */
	takesTests: (id: RunnerId) => boolean;
	send: (id: RunnerId, f: DailyTestFrame) => boolean;
	/** The online runner that sends `repo`'s daily test to the Claude cloud: only for a repo switched there (FOX-322); default none. */
	cloudRunner?: (repo: string) => RunnerId | undefined;
	/** The repos the owner turned off for that runner (FOX-149); default none. */
	repoOff?: (id: RunnerId) => readonly string[];
	/** That runner's name, for a skipped repo's record. */
	name?: (id: RunnerId) => string;
	/** How often it looks at the clock. Default 30s. */
	intervalMs?: number;
	now?: () => number;
	log?: (m: string) => void;
}

/**
 * Decides once at each day's set time (FOX-70): a repo switched to the
 * Claude cloud goes to an online runner with a cloud task, whichever is
 * chosen (FOX-322); the others go to the chosen runner if it is online, else they
 * are not tested that day (no catch-up, no other runner). Never through the scheduler: no limit,
 * quota or auto-start applies. The next time is armed at start and after
 * each decision or settings change, always strictly after now, so a hub
 * started after today's time waits for tomorrow's.
 */
export class DailyTimer {
	readonly #o: DailyTimerOptions;
	readonly #now: () => number;
	#next?: number;
	#timer?: ReturnType<typeof setInterval>;

	constructor(o: DailyTimerOptions) {
		this.#o = o;
		this.#now = o.now ?? Date.now;
	}

	start() {
		this.arm();
		this.#timer = setInterval(() => this.tick(), this.#o.intervalMs ?? 30_000);
		this.#timer.unref?.();
	}

	stop() {
		clearInterval(this.#timer);
	}

	/** (Re)computes the next time from the stored settings. */
	arm() {
		const s = this.#o.store.settings();
		this.#next = s && nextDailyAt(s.time, this.#now());
	}

	/** Where `repo`'s daily test would run if its time came now: what `tick` goes by. */
	place(repo: string): TestPlace {
		const s = this.#o.store.settings();
		if (!s)
			return {
				runners: [],
				why: "Not set up: choose the daily test's runner and time",
			};
		const cloud = this.#o.cloudRunner?.(repo);
		if (cloud !== undefined) return { cloud, runners: [] };
		const name = this.#o.name?.(s.runner) ?? s.runner;
		if (!this.#o.takesTests(s.runner))
			return {
				runners: [],
				why: `${name} is offline or preparing to shut down, so it does not run`,
			};
		if (this.#o.repoOff?.(s.runner).includes(repo))
			return { runners: [], why: `${name} does not handle this repo` };
		return { runners: [{ id: s.runner }] };
	}

	tick() {
		if (this.#next === undefined || this.#now() < this.#next) return;
		const s = this.#o.store.settings();
		this.arm();
		if (!s) return;
		const log = this.#o.log ?? (() => {});
		const own: { name: string; place: TestPlace }[] = [];
		for (const { name } of listRepos(this.#o.repos)) {
			const place = this.place(name);
			if (place.cloud === undefined) {
				own.push({ name, place });
				continue;
			}
			this.#ask(name, place.cloud, true);
			log(
				`daily test: asked ${place.cloud} to send ${name} to the Claude cloud`,
			);
		}
		if (!this.#o.takesTests(s.runner)) {
			log(
				`daily test: ${s.runner} offline or preparing to shut down at ${s.time}, its ${own.length} repo(s) not run today`,
			);
			return;
		}
		let asked = 0;
		for (const { name, place } of own) {
			if (place.why !== undefined) {
				this.#skip(name, s.runner, place.why);
				continue;
			}
			this.#ask(name, s.runner);
			asked++;
		}
		log(`daily test: asked ${s.runner} to test ${asked} repo(s)`);
	}

	#ask(repo: string, runner: RunnerId, cloud?: true) {
		const last = this.#o.store.last(repo, runner);
		this.#o.send(runner, {
			t: "daily",
			repo,
			...(last && { last }),
			...(cloud && { cloud }),
		});
	}

	/**
	 * A repo the runner does not handle (FOX-149): a record saying so, not a
	 * failure; one only while the repo's newest record is not that already.
	 */
	#skip(repo: string, runner: RunnerId, skipped: string) {
		const newest = this.#o.store.list().find((r) => r.repo === repo);
		if (newest?.runner === runner && newest.skipped === skipped) return;
		const none = { pass: 0, fail: 0, skip: 0, ok: true, failed: [], tail: "" };
		this.#o.store.add(
			{
				repo,
				commit: "",
				at: new Date(this.#now()).toISOString(),
				unit: none,
				e2e: { ...none, failed: [] },
				skipped,
			},
			runner,
		);
	}
}
