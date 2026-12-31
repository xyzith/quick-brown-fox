import { join } from "node:path";
import { checkWeeklyConfig, repoByName } from "@fox/shared";
import { WEEKLY_PROMPT, WEEKLY_TITLE } from "../manager.ts";
import type { Runner } from "../runner.ts";
import { readJson, writePrivate } from "../store.ts";
import { fetchSync, hasSyncRemote } from "../sync.ts";
import { RESTARTING } from "./common.ts";

/**
 * The least time between two checks of one repo: a week, less some room for
 * the hub's timer being late the week before and for a clock change.
 */
export const WEEKLY_MIN_MS = (7 * 24 - 2) * 60 * 60_000;

/**
 * The weekly check (FOX-261): on the hub's request it opens a planner with
 * the runner's own prompt. The hub is not trusted: the owner's signature on
 * the settings is checked each time, and a repo is never checked twice in a
 * week however often the hub asks.
 */
export class WeeklyChecks {
	readonly #r: Runner;
	#path = "";
	/** When each repo's last check was opened (ms), kept across restarts. */
	#last = new Map<string, number>();
	/** One write at a time, and apart from it one report at a time, in order. */
	#saves: Promise<unknown> = Promise.resolve();
	#reports: Promise<unknown> = Promise.resolve();

	constructor(r: Runner) {
		this.#r = r;
	}

	async open(stateDir: string) {
		this.#path = join(stateDir, "weekly-checks.json");
		const saved = await readJson<Record<string, number>>(this.#path);
		this.#last = new Map(Object.entries(saved ?? {}));
	}

	/** The hub's `weekly` frame; what became of it goes back as an op. */
	async check(repo: string, config: unknown) {
		let result: { session: string } | { error: string };
		try {
			result = { session: await this.#open(repo, config) };
		} catch (e) {
			result = { error: (e as Error).message };
		}
		this.#r.log(
			`weekly check of ${repo}: ${"error" in result ? result.error : `session ${result.session}`}`,
		);
		this.#report("runner", "weekly.opened", { repo, ...result });
	}

	async #open(repo: string, config: unknown): Promise<string> {
		const r = this.#r;
		if (r.restarting) throw new Error(RESTARTING);
		const signed = await checkWeeklyConfig(config, r.keyOf);
		if (!signed.ok) throw new Error(signed.error);
		const { runner, repos } = signed.settings;
		if (runner !== r.id)
			throw new Error("the signed settings name another runner");
		if (!repos.includes(repo) || !repoByName(repo, r.repos.list))
			throw new Error(
				`${repo} is not among the signed settings' repos, or not on the repo list`,
			);
		const agent = r.agents.agentOrThrow(undefined).id;
		if (!r.quotaWatch.quotaOk(false, agent))
			throw new Error("the runner was short of quota");
		// Taken before the first wait below, so two requests cannot both pass.
		const now = (r.o.now ?? Date.now)();
		const last = this.#last.get(repo);
		if (last !== undefined && now - last < WEEKLY_MIN_MS)
			throw new Error(
				"it already ran less than a week ago: this runner checks a repo at most once a week",
			);
		this.#last.set(repo, now);
		try {
			await this.#save();
			const clone = await r.repos.cloneProblem(repo);
			if (clone) throw new Error(clone);
			const sandbox = await r.sandbox.problem();
			if (sandbox) throw new Error(sandbox);
			const cwd = r.repos.dir(repo);
			// The session cannot write in the clone (FOX-316), so not fetch.
			if (await hasSyncRemote(cwd)) await fetchSync(cwd);
			const session = await r.sessions.create(cwd, WEEKLY_PROMPT, {
				title: WEEKLY_TITLE,
				planner: true,
				weekly: true,
				agent,
			});
			await r.broadcast("session.created", { sessionId: session, cwd });
			return session;
		} catch (e) {
			// It opened nothing: that does not use up the week.
			if (last === undefined) this.#last.delete(repo);
			else this.#last.set(repo, last);
			await this.#save();
			throw e;
		}
	}

	#save() {
		const saved = this.#saves.then(() =>
			writePrivate(this.#path, JSON.stringify(Object.fromEntries(this.#last))),
		);
		this.#saves = saved.catch(() => {});
		return saved;
	}

	/**
	 * A session's turn ended; the hub hears of a weekly check's. One that ended
	 * well without a draft waiting needs its claude no longer: nobody watches
	 * the chat to close it. A message there resumes it.
	 */
	async turnEnded(session: string, event: unknown) {
		if (!(await this.#r.sessions.isWeekly(session))) return;
		const e = event as {
			subtype?: string;
			is_error?: boolean;
			result?: unknown;
		};
		const failed = e.is_error || (e.subtype && e.subtype !== "success");
		this.#report(session, "weekly.ended", {
			...(failed && {
				error: `the check ended with an error: ${typeof e.result === "string" && e.result ? e.result : e.subtype}`,
			}),
		});
		if (!failed) await this.#r.closings.closePlanned(session);
	}

	/** Its claude is gone: said to the hub, which knows whether a turn had ended well. */
	async exited(session: string) {
		if (await this.#r.sessions.isWeekly(session))
			this.#report(session, "weekly.ended", {
				error: "claude exited before the check finished",
			});
	}

	#report(session: string, op: string, args: Record<string, unknown>) {
		const r = this.#r;
		this.#reports = this.#reports
			.then(() => r.whenHub(() => r.ticketCall(undefined, session, op, args)))
			.catch((e) => r.log(`${op}: ${(e as Error).message}`));
	}
}
