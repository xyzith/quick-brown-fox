/**
 * What e2e-main.test.ts (the shell) hands its topic modules (FOX-67), and
 * helpers built on it. A module under runner/test/e2e-main/ exports
 * `register(ctx: MainCtx)` and declares its tests there; it may rely on the
 * shell's set-up (the device paired, auto-start paused) and nothing another
 * module left behind.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	Repo,
	SessionHistory,
	SessionInfo,
	SigningKey,
	Ticket,
} from "@fox/shared";
import type { Relay } from "../../../hub/src/relay.ts";
import type { RunnerStore } from "../../../hub/src/runners.ts";
import type { TicketStore } from "../../../hub/src/tickets.ts";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../../src/paths.ts";
import type { Runner, RunnerOptions } from "../../src/runner.ts";
import type { webDirs } from "./browser.ts";
import { ticketPromptOf } from "./phase-docs.ts";
import type { namedRepos } from "./repos.ts";
import type { pairedPage } from "./tickets-ui.ts";
import { git, waitFor } from "./util.ts";

export interface MainCtx {
	// Set up by the shell's before() and set-up tests: read them at use time.
	/** The paired device (the browser stand-in). */
	readonly device: DeviceClient;
	/** The NOVA runner; a test that starts another in its place sets it (or uses restartTo). */
	runner: Runner;
	/** Scratch dir of this run. */
	readonly tmp: string;
	readonly paths: RunnerPaths;
	/** The hub's base URL, ws://127.0.0.1:<port>. */
	readonly base: string;
	readonly relay: Relay;
	readonly web: Awaited<ReturnType<typeof webDirs>>;
	// Made when the shell loads.
	readonly tickets: TicketStore;
	readonly runners: RunnerStore;
	/** The hub's SQLite file (tamper writes it behind the hub's back). */
	readonly dbPath: string;
	readonly named: ReturnType<typeof namedRepos>;
	/** The named repos the pickers show first. */
	readonly REPOS: Repo[];
	/** The hub's repo list: REPOS, then every repo a test listed. */
	readonly testRepos: Repo[];
	readonly OTHER: string;
	readonly NOVA_NAME: string;
	readonly OTHER_NAME: string;
	/** What the runner logged. */
	readonly runnerLog: string[];
	readonly NO_SESSION: string;
	/** fixtures/fake-claude.mjs. */
	readonly FAKE: string;
	/** The runner's Access common name. */
	readonly CN: string;
	/** NOVA's limits while the tests start tickets by hand. */
	readonly ROOMY: { nova: number; rho: number };
	/** The 工單 tab's page, paired with the runner on first use. */
	readonly ticketsPage: ReturnType<typeof pairedPage>;
	/** Lists a temp repo for the hub (name = its path); returns the path. */
	listed(path: string): string;
	connectDevice(key: SigningKey, runnerPub?: string): Promise<DeviceClient>;
	pairWith(
		d: DeviceClient,
		typed: (code: string) => string[],
		meanwhile?: () => Promise<void>,
	): Promise<{
		cli: PromiseSettledResult<boolean>;
		done: PromiseSettledResult<string>;
		said: string[];
	}>;
	/** Stops the runner, starts `next` in its place, waits for `d` to see it. */
	restartTo(next: Runner, d: DeviceClient): Promise<void>;
	startPlanner(repo: string): Promise<{
		sessionId: string;
		foxEnv: Record<string, string>;
		argv: string[];
		cwd: string;
		env: Record<string, string>;
	}>;
	/** A runner on the shared paths and hub; `extra` overrides its options. */
	makeRunner(extra?: Partial<RunnerOptions>): Runner;
	tamper(id: number, f: (t: Ticket) => void): void;
	approve(id: number, opts?: { prompt?: string }): Promise<Ticket>;
	sessionCount(): Promise<number>;
	firstUserOf(sessionId: string): Promise<string>;
	systemPrompt(argv: string[]): string;
	setAutoStart(on: boolean): Promise<void>;
	freeNova(): void;
	quietNova(): Promise<void>;
}

/**
 * Helpers for the 驗收 tests on one temp repo (#33, #35): its git, a ticket
 * session started on it, 退回重做, and the runner's notes on a 驗收.
 */
export function acceptKit(ctx: MainCtx, repoOf: () => string) {
	const { tickets, approve } = ctx;
	const sock = () => controlSocket(ctx.paths);
	const commit = async (cwd: string, file: string, text: string) => {
		await writeFile(join(cwd, file), text);
		git(cwd, "add", ".");
		git(cwd, "commit", "-qm", `${file}: ${text.trim()}`);
		return git(cwd, "rev-parse", "HEAD");
	};
	const historyOf = async (id: string) =>
		(
			await ctx.device.request<SessionHistory, "session.history">(
				"session.history",
				{ sessionId: id, fromSeq: 0 },
			)
		).events.map(
			(e) =>
				e.event as {
					type: string;
					message?: { content: { text?: string }[] };
					argv?: string[];
				},
		);
	const usersOf = async (id: string) =>
		(await historyOf(id))
			.filter((e) => e.type === "user")
			.map((e) => e.message?.content[0]?.text ?? "");
	/** Waits until the session's last turn has its result (nothing mid-turn). */
	const idle = (id: string) =>
		waitFor(async () => {
			const types = (await historyOf(id)).map((e) => e.type);
			const users = types.flatMap((x, i) => (x === "user" ? [i] : []));
			return types.indexOf("result", users.at(-1)) > 0;
		}, `the last turn of ${id}`);
	/** The brief of the latest come-back (退回重做 → 開工). */
	const backBrief = (id: string, nth: number) =>
		waitFor(async () => {
			const back = (await usersOf(id)).filter((x) => /is back/.test(x));
			return back.length >= nth ? back[nth - 1] : undefined;
		}, `come-back brief #${nth} of ${id}`);
	const lastSystemPrompt = async (id: string) => {
		const argv = (await historyOf(id)).filter((e) => e.argv).at(-1)
			?.argv as string[];
		return ticketPromptOf(argv);
	};
	const startTicket = async (title: string) => {
		const t = tickets.create(
			{ title, repo: repoOf(), story: "s", acceptance: ["a"], weight: "light" },
			"user",
		);
		await approve(t.id);
		// The runner may be starting another ticket meanwhile (#54: several
		// run at once): try again until it takes this one.
		const ack = await waitFor(async () => {
			const r = await ctx.device.command("session.create", {
				cwd: repoOf(),
				prompt: "go",
				ticket: t.id,
			});
			return /another ticket is starting/.test(r.error ?? "") ? undefined : r;
		}, `start ticket ${t.id}`);
		assert.equal(ack.ok, true, ack.error ?? "");
		const sid = (ack.result as { sessionId: string }).sessionId;
		const token = await waitFor(async () => {
			const e = (await historyOf(sid))[0] as
				| { foxEnv?: Record<string, string> }
				| undefined;
			return e?.foxEnv?.FOX_SESSION_TOKEN;
		}, "ticket session init");
		const wt = (
			await ctx.device.request<{ sessions: SessionInfo[] }, "session.list">(
				"session.list",
				{},
			)
		).sessions.find((x) => x.sessionId === sid)?.worktree;
		assert.ok(wt, "worktree");
		const wtPath = git(repoOf(), "worktree", "list", "--porcelain")
			.split("\n\n")
			.find((b) => b.includes(`branch refs/heads/${wt.branch}`))
			?.split("\n")[0]
			.slice("worktree ".length) as string;
		await idle(sid);
		return { id: t.id, sid, token, wtPath, branch: wt.branch };
	};
	/** 退回重做 + 開工: the same session gets the ticket back. */
	const sendBack = async (id: number, sid: string) => {
		await approve(id);
		// What 開工 sends with an empty 補充指示.
		const again = await ctx.device.command("session.create", {
			cwd: repoOf(),
			prompt: "Start.",
			ticket: id,
		});
		assert.equal(again.ok, true, again.error ?? "");
		assert.equal((again.result as { sessionId: string }).sessionId, sid);
	};
	const acceptFailed = (id: number) =>
		waitFor(
			() =>
				tickets
					.events(id)
					.filter((e) => e.by === "runner" && /^Accept failed: /.test(e.text))
					.at(-1)?.text,
			"驗收 failed",
			15_000,
		);
	return {
		sock,
		git,
		commit,
		historyOf,
		usersOf,
		idle,
		backBrief,
		lastSystemPrompt,
		startTicket,
		sendBack,
		acceptFailed,
	};
}
