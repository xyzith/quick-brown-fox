import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	DAILY_TAIL,
	type DailyPart,
	type DailyResult,
	noteTail,
} from "@fox/shared";
import { hookOptions } from "./git-hooks.ts";
import type { Sandbox } from "./sandbox.ts";
import {
	checkedOut,
	commitOf,
	fetchSync,
	hasSyncRemote,
	SYNC_REMOTE,
} from "./sync.ts";
import { DAILY_TEST_TIMEOUT_MS, runTests } from "./ticket-run.ts";
import { runSetup } from "./worktree.ts";

const run = promisify(execFile);
/** Its large buffer is for a cloud suite's whole output (daily-cloud.ts). */
export const git = async (cwd: string, ...args: string[]) =>
	(
		await run("git", ["-C", cwd, ...(await hookOptions(cwd)), ...args], {
			maxBuffer: 200_000_000,
			timeout: 120_000,
		})
	).stdout.trim();

export type DailyRun =
	| { ran: true; result: DailyResult }
	/** Main has not moved since the last record (`commit`), or it cannot run (`reason`). */
	| { ran: false; commit?: string; reason?: string };

/** A suite that produced no counts: failed, with why as its tail. */
export const broken = (why: string): DailyPart => ({
	pass: 0,
	fail: 0,
	skip: 0,
	ok: false,
	failed: [],
	tail: why.slice(-DAILY_TAIL),
});

/** What a record keeps of a suite's result; one killed at a time limit is marked. */
export const dailyPart = ({
	pass,
	fail,
	skip,
	ok,
	failed,
	tail,
	flaky,
	times,
	timedOut,
}: Omit<DailyPart, "timedOut"> & { timedOut?: boolean }): DailyPart => ({
	pass,
	fail,
	skip,
	ok: ok && !timedOut,
	failed,
	flaky,
	times,
	tail: timedOut
		? noteTail(
				"killed at the time limit; counts are only what came before.",
				tail,
				DAILY_TAIL,
			)
		: tail,
	...(timedOut && { timedOut }),
});

/** A run whose suites could not start: both failed, with why. */
const brokenRun = (repo: string, commit: string, why: string): DailyRun => ({
	ran: true,
	result: { repo, commit, unit: broken(why), e2e: broken(why) },
});

/**
 * The commit a daily test of `repoDir` runs at: the newest of its checked-
 * out base on fox-sync (fetched; the checkout is never touched). A
 * `DailyRun` = it ends here: nothing new since `last`, or main cannot be read.
 */
export async function dailyCommit(
	repoDir: string,
	name: string,
	last?: string,
): Promise<{ top: string; commit: string } | DailyRun> {
	const no = (reason: string) => ({ ran: false as const, reason });
	let top: string;
	try {
		top = await git(repoDir, "rev-parse", "--show-toplevel");
	} catch {
		return no(`not a git repo: ${repoDir}`);
	}
	if (!(await hasSyncRemote(top)))
		return no(`${top} has no ${SYNC_REMOTE} remote`);
	const base = await checkedOut(top);
	if (!base) return no(`${top} is on a detached HEAD`);
	const ref = `refs/remotes/${SYNC_REMOTE}/${base}`;
	try {
		await fetchSync(top);
	} catch (e) {
		// Main cannot be read: a failed record at the last main this clone
		// knows, so the tab shows it (the hub never skips a broken run).
		const why = `git fetch ${SYNC_REMOTE} failed: ${(e as Error).message}`;
		const known = await commitOf(top, ref);
		return known ? brokenRun(name, known, why) : no(why);
	}
	const commit = await commitOf(top, ref);
	if (!commit) return no(`no ${SYNC_REMOTE}/${base}`);
	if (commit === last) return { ran: false, commit };
	return { top, commit };
}

/**
 * The daily full test of one repo (FOX-70): fetch its fox-sync (no fast-
 * forward: the checkout is never touched), take the newest commit of the
 * checked-out base there (X), and unless that is `last`, check X out
 * detached in a worktree of its own under `stateDir/daily`, run the
 * repo's worktree-setup and then `.fox/test-unit` and
 * `.fox/test-e2e` there, and remove the worktree. A suite that cannot
 * run (setup failed, no script, git error) is a failed part with why.
 * Each suite may run `timeoutMs` (FOX-124), longer than a ticket's test.
 */
export async function runDaily(
	sandbox: Sandbox,
	repoDir: string,
	name: string,
	stateDir: string,
	last?: string,
	timeoutMs = DAILY_TEST_TIMEOUT_MS,
): Promise<DailyRun> {
	const at = await dailyCommit(repoDir, name, last);
	if ("ran" in at) return at;
	const { top, commit } = at;

	const dir = join(stateDir, "daily");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const prefix = `${name.replace(/[^\w.-]/g, "_")}-`;
	// What a run killed with the runner (stop, reboot) left behind.
	for (const old of await readdir(dir))
		if (old.startsWith(prefix)) await dropWorktree(top, join(dir, old));
	const path = join(dir, `${prefix}${Date.now()}`);
	try {
		await git(top, "worktree", "add", "--detach", path, commit);
	} catch (e) {
		const why = `git worktree add: ${(e as Error).message}`;
		return brokenRun(name, commit, why);
	}
	try {
		const why = await setupProblem(sandbox, top, path, commit);
		if (why) return brokenRun(name, commit, why);
		const suite = async (kind: "unit" | "e2e"): Promise<DailyPart> => {
			try {
				return dailyPart(
					await runTests(sandbox, path, kind, undefined, { timeoutMs }),
				);
			} catch (e) {
				return broken((e as Error).message);
			}
		};
		const unit = await suite("unit");
		const e2e = await suite("e2e");
		return { ran: true, result: { repo: name, commit, unit, e2e } };
	} finally {
		await dropWorktree(top, path);
	}
}

/**
 * Runs the repo's worktree-setup in temp worktree `path` (daily, test job);
 * why it failed (with the last `tail` chars of its log), if it did.
 */
export async function setupProblem(
	sandbox: Sandbox,
	top: string,
	path: string,
	commit: string,
	tail?: number,
): Promise<string | undefined> {
	const log = `${path}.setup.log`;
	const setup = await runSetup(
		sandbox,
		{ repo: top, path, branch: "", base: commit },
		log,
	);
	if (!setup.ran || (setup.code === 0 && !setup.timedOut)) return undefined;
	const out = await readFile(log, "utf8").catch(() => "");
	return `.fox/worktree-setup failed (${setup.timedOut ? "timed out" : `exit ${setup.code}`}):\n${tail === undefined ? out : out.slice(-tail)}`;
}

/** Removes a temp worktree (daily, test job; or its setup log) and git's record of it. */
export async function dropWorktree(top: string, path: string) {
	if (path.endsWith(".setup.log")) return rm(path, { force: true });
	await git(top, "worktree", "remove", "--force", path).catch(async () => {
		await rm(path, { recursive: true, force: true });
		await git(top, "worktree", "prune").catch(() => {});
	});
	await rm(`${path}.setup.log`, { force: true });
}
