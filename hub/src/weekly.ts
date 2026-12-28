import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	isSessionId,
	isWeeklyConfig,
	nextWeeklyAt,
	type RunnerId,
	type TicketOpFrame,
	ticketRef,
	type WeeklyCheckFrame,
	type WeeklyConfig,
	type WeeklyRun,
	type WeeklyState,
} from "@fox/shared";
import { TicketError } from "./tickets.ts";

interface RunRow {
	id: number;
	repo: string;
	at: string;
	runner: RunnerId;
	session: string | null;
	ticket: number | null;
	done: number;
	error: string | null;
}

const toRun = (r: RunRow): WeeklyRun => ({
	repo: r.repo,
	at: r.at,
	runner: r.runner,
	...(r.session !== null && { session: r.session }),
	...(r.ticket !== null && { ticket: Number(r.ticket) }),
	...(r.done && { done: true as const }),
	...(r.error !== null && { error: r.error }),
});

/**
 * The weekly check's signed settings and what each check came to (FOX-261),
 * in the hub's SQLite file (its own connection, like DailyStore). The hub
 * cannot check the signature: it keeps the settings as signed and hands them
 * to the runner, which does.
 */
export class WeeklyStore {
	readonly #db: DatabaseSync;

	constructor(path: string) {
		if (path !== ":memory:") {
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			chmodSync(dirname(path), 0o700);
		}
		this.#db = new DatabaseSync(path);
		this.#db.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE IF NOT EXISTS weekly_settings (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				config TEXT NOT NULL,
				active INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS weekly_runs (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				repo TEXT NOT NULL,
				at TEXT NOT NULL,
				runner TEXT NOT NULL,
				session TEXT,
				ticket INTEGER,
				done INTEGER NOT NULL DEFAULT 0,
				error TEXT
			);
		`);
	}

	/** The settings last saved, on or off; undefined until the first save. */
	config(): WeeklyConfig | undefined {
		return this.#settings()?.config;
	}

	/** The settings the timer runs by: none while turned off. */
	active(): WeeklyConfig | undefined {
		const s = this.#settings();
		return s?.active ? s.config : undefined;
	}

	#settings() {
		const r = this.#db
			.prepare("SELECT config, active FROM weekly_settings WHERE id = 1")
			.get() as { config: string; active: number } | undefined;
		return (
			r && {
				config: JSON.parse(r.config) as WeeklyConfig,
				active: r.active === 1,
			}
		);
	}

	/** Saves signed settings, which also turns the check on. */
	save(config: WeeklyConfig) {
		this.#db
			.prepare(
				"INSERT OR REPLACE INTO weekly_settings (id, config, active) VALUES (1, ?, 1)",
			)
			.run(JSON.stringify(config));
	}

	/** Off: the settings stay, for the form. Needs no signature: it only stops things. */
	turnOff() {
		this.#db.exec("UPDATE weekly_settings SET active = 0");
	}

	add(r: Pick<WeeklyRun, "repo" | "at" | "runner" | "error" | "ticket">) {
		this.#db
			.prepare(
				"INSERT INTO weekly_runs (repo, at, runner, error, ticket) VALUES (?, ?, ?, ?, ?)",
			)
			.run(r.repo, r.at, r.runner, r.error ?? null, r.ticket ?? null);
	}

	/** Each repo's newest run, by name. */
	latest(): WeeklyRun[] {
		const rows = this.#db
			.prepare(
				"SELECT * FROM weekly_runs WHERE id IN (SELECT MAX(id) FROM weekly_runs GROUP BY repo) ORDER BY repo",
			)
			.all() as unknown as RunRow[];
		return rows.map(toRun);
	}

	/** The last draft a weekly check made for `repo`. */
	lastTicket(repo: string): number | undefined {
		const r = this.#db
			.prepare(
				"SELECT ticket FROM weekly_runs WHERE repo = ? AND session IS NOT NULL AND ticket IS NOT NULL ORDER BY id DESC LIMIT 1",
			)
			.get(repo) as { ticket: number } | undefined;
		return r && Number(r.ticket);
	}

	/** The check planner `session` runs, if it is one. */
	bySession(session: string): WeeklyRun | undefined {
		const r = this.#db
			.prepare("SELECT * FROM weekly_runs WHERE session = ?")
			.get(session) as unknown as RunRow | undefined;
		return r && toRun(r);
	}

	/**
	 * The runner's answer to its newest request for `repo`: the planner it
	 * opened, or why not. Anything else (an answer to no request, a second
	 * one) changes nothing.
	 */
	opened(
		repo: string,
		runner: RunnerId,
		{ session, error }: { session?: string; error?: string },
	) {
		this.#db
			.prepare(
				`UPDATE weekly_runs SET session = ?, error = ?
				WHERE id = (SELECT MAX(id) FROM weekly_runs WHERE repo = ?)
				AND runner = ? AND session IS NULL AND error IS NULL`,
			)
			.run(session ?? null, error ?? null, repo, runner);
	}

	drafted(session: string, ticket: number) {
		this.#db
			.prepare(
				"UPDATE weekly_runs SET ticket = ?, error = NULL WHERE session = ?",
			)
			.run(ticket, session);
	}

	/**
	 * A turn of `session` ended. A good one settles the check for good; an
	 * error only says why there is no result yet, so a later good turn (a
	 * usage limit reset, the owner writing in the chat) replaces it. The first
	 * error stays: closing a failed check's chat must not hide why it failed.
	 */
	ended(session: string, error?: string) {
		this.#db
			.prepare(
				error === undefined
					? "UPDATE weekly_runs SET done = 1, error = ? WHERE session = ?"
					: "UPDATE weekly_runs SET error = ? WHERE session = ? AND done = 0 AND ticket IS NULL AND error IS NULL",
			)
			.run(error ?? null, session);
	}
}

export interface WeeklyTimerOptions {
	store: WeeklyStore;
	/** Why that runner cannot check `repo` now (offline, quota, repo turned off). */
	blocked: (id: RunnerId, repo: string) => string | undefined;
	send: (id: RunnerId, f: WeeklyCheckFrame) => boolean;
	/** Whether ticket N is a draft the owner has not approved or cancelled. */
	waiting: (ticket: number) => boolean;
	/** How often it looks at the clock. Default 30s. */
	intervalMs?: number;
	now?: () => number;
	log?: (m: string) => void;
}

/**
 * Decides once at each week's set time, repo by repo: the runner is asked to
 * open the check, or the repo is skipped with the reason. No catch-up: like
 * DailyTimer, the next time is always strictly after now.
 */
export class WeeklyTimer {
	readonly #o: WeeklyTimerOptions;
	readonly #now: () => number;
	#next?: number;
	#timer?: ReturnType<typeof setInterval>;

	constructor(o: WeeklyTimerOptions) {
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
		const s = this.#o.store.active()?.body;
		this.#next = s && nextWeeklyAt(s.day, s.time, this.#now());
	}

	tick() {
		if (this.#next === undefined || this.#now() < this.#next) return;
		const at = new Date(this.#next).toISOString();
		const config = this.#o.store.active();
		this.arm();
		if (!config) return;
		for (const repo of config.body.repos) this.#check(repo, at, config);
	}

	#check(repo: string, at: string, config: WeeklyConfig) {
		const { store, blocked, waiting, send, log } = this.#o;
		const { runner } = config.body;
		const last = store.lastTicket(repo);
		const ticket = last !== undefined && waiting(last) ? last : undefined;
		const error =
			blocked(runner, repo) ??
			(ticket === undefined
				? undefined
				: `the last check's draft ${ticketRef(ticket)} is still waiting for you: approve or cancel it`);
		// The row first: the runner's answer looks for it.
		store.add({ repo, at, runner, error, ticket });
		if (!error && !send(runner, { t: "weekly", repo, config }))
			store.opened(repo, runner, { error: "the runner went offline" });
		log?.(`weekly check of ${repo}: ${error ?? `asked ${runner}`}`);
	}

	state(): WeeklyState {
		const config = this.#o.store.config();
		if (!config) return { settings: null, runs: this.#o.store.latest() };
		const { runner, day, time, repos } = config.body;
		return {
			settings: { runner, day, time, repos },
			...(this.#next !== undefined && {
				next: new Date(this.#next).toISOString(),
			}),
			runs: this.#o.store.latest(),
		};
	}

	/** Saves what the owner's page signed; the reason when it is refused. */
	save(config: unknown, known: (id: RunnerId) => boolean): string | undefined {
		if (!isWeeklyConfig(config))
			return "The weekly check's settings are malformed";
		if (!known(config.body.runner)) return "No such runner";
		this.#o.store.save(config);
		this.arm();
	}

	turnOff() {
		this.#o.store.turnOff();
		this.arm();
	}
}

/**
 * What a draft op of session `session` is let do, checked before it reaches
 * the ticket store: a weekly check makes one draft for its own repo, a
 * low-priority refactor whatever it asked for, and changes no other nor
 * those three fields of its own. The
 * args to use; other sessions' pass unchanged. Throws the reason.
 */
export function weeklyDraftArgs(
	store: WeeklyStore,
	session: string,
	args: Record<string, unknown>,
	/** The draft an update names; none = a create. */
	ticket?: number,
): Record<string, unknown> {
	const run = store.bySession(session);
	if (!run) return args;
	if (ticket === undefined && run.ticket !== undefined)
		throw new TicketError(
			`At most one draft per weekly check: this one already made ${ticketRef(run.ticket)}. Improve it with draft update, or stop here.`,
		);
	if (ticket !== undefined && ticket !== run.ticket)
		throw new TicketError("A weekly check can only update its own draft");
	// An update leaves them alone: the owner may have changed them since.
	if (ticket !== undefined) {
		const { kind: _k, priority: _p, repo: _r, ...rest } = args;
		return rest;
	}
	return { ...args, kind: "refactor", priority: "low", repo: run.repo };
}

/** What became of a check (`weekly.opened`, `weekly.ended`), from the runner it was asked of. */
export function weeklyOp(
	store: WeeklyStore,
	f: TicketOpFrame,
	from: RunnerId,
): Record<string, never> {
	const { repo, session } = f.args;
	const error =
		typeof f.args.error === "string" ? f.args.error.slice(0, 500) : undefined;
	if (f.op === "weekly.ended") store.ended(f.session, error);
	else if (
		f.session === "runner" &&
		typeof repo === "string" &&
		(error !== undefined || isSessionId(session))
	)
		store.opened(
			repo,
			from,
			error === undefined ? { session: session as string } : { error },
		);
	else throw new TicketError("weekly.opened: malformed");
	return {};
}
