import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { TestKind } from "@fox/shared";
import { dropWorktree, setupProblem } from "./daily.ts";
import { hookOptions } from "./git-hooks.ts";
import { type Sandbox, withTmp } from "./sandbox.ts";
import { commitOf, SYNC_REMOTE } from "./sync.ts";
import { runTests, type TestRunResult } from "./ticket-run.ts";

/**
 * Test jobs (FOX-122): the session's runner snapshots its worktree into a
 * commit and pushes it to fox-sync's `refs/fox/test/<job>`; the runner
 * the hub hands the job to fetches exactly that ref, runs the tests in a
 * temp worktree and removes the worktree and both copies of the ref.
 */

const TEST_REF_PREFIX = "refs/fox/test/";
const testRef = (job: string) => `${TEST_REF_PREFIX}${job}`;

const run = promisify(execFile);
async function git(
	cwd: string,
	args: string[],
	env: NodeJS.ProcessEnv = {},
	timeout = 120_000,
): Promise<string> {
	try {
		const { stdout } = await run(
			"git",
			["-C", cwd, ...(await hookOptions(cwd)), ...args],
			{
				maxBuffer: 10_000_000,
				timeout,
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
			},
		);
		return stdout.trim();
	} catch (e) {
		const err = e as { stderr?: string; message: string };
		throw new Error((err.stderr || err.message).trim());
	}
}

/** The repo top level of `cwd`. */
export const topOf = (cwd: string) =>
	git(cwd, ["rev-parse", "--show-toplevel"]);

/**
 * A commit of the worktree at `top` as it is now: HEAD as parent, every
 * tracked change (staged or not) and untracked file that is not ignored.
 * Like `git stash create`, but nothing in the worktree, its index or its
 * refs changes: the tree is built in a copy of the index. The message
 * names the job, so two jobs of the same state are two commits. Copying and
 * adding are done in the sandbox: a session may have made the index a link to
 * a secret, or a nested repo whose config names what git runs.
 */
export async function snapshot(
	sandbox: Sandbox,
	top: string,
	job: string,
): Promise<string> {
	const index = await git(top, [
		"rev-parse",
		"--path-format=absolute",
		"--git-path",
		"index",
	]);
	return withTmp(async (dir) => {
		const tmpIndex = join(dir, "index");
		// The copy keeps the index's mtime (-p): git trusts an entry's stat data
		// only for files older than the index, so a fresh mtime would hide a
		// same-size edit made in the index's second (racy git).
		const env = { GIT_INDEX_FILE: tmpIndex };
		const add =
			'set -e; if [ -e "$1" ]; then cp -p "$1" "$TMPDIR/index"; fi; GIT_INDEX_FILE="$TMPDIR/index" git add -A';
		const b = await sandbox.script(
			top,
			["-c", add, "add", index],
			{ ...process.env },
			dir,
		);
		await run(b.bin, b.args, { cwd: top, env: b.env, timeout: 120_000 });
		const tree = await git(top, ["write-tree"], env);
		return await git(
			top,
			["commit-tree", tree, "-p", "HEAD", "-m", `fox test job ${job}`],
			{
				GIT_AUTHOR_NAME: "fox",
				GIT_AUTHOR_EMAIL: "fox@invalid",
				GIT_COMMITTER_NAME: "fox",
				GIT_COMMITTER_EMAIL: "fox@invalid",
			},
		);
	});
}

/** Pushes `commit` to fox-sync as the job's ref. */
export const pushTestRef = (top: string, commit: string, job: string) =>
	git(top, ["push", "--quiet", SYNC_REMOTE, `${commit}:${testRef(job)}`]);

/** Deletes the job's ref on fox-sync (gone already is fine). */
export const dropTestRef = (top: string, job: string) =>
	git(top, ["push", "--quiet", SYNC_REMOTE, `:${testRef(job)}`]).then(
		() => {},
		() => {},
	);

export interface TestJobSpec {
	job: string;
	ticket: number;
	commit: string;
	kind: TestKind;
	files?: string[];
}

/** Fetches the job's ref (only that one) and refuses one that names another commit. */
async function checkTestRef(top: string, j: TestJobSpec) {
	const ref = testRef(j.job);
	await git(top, [
		"fetch",
		"--quiet",
		"--no-tags",
		SYNC_REMOTE,
		`+${ref}:${ref}`,
	]);
	const got = await commitOf(top, ref);
	if (got !== j.commit)
		throw new Error(
			`Refused: the job's commit ${j.commit.slice(0, 12)} is not what ${ref} names on ${SYNC_REMOTE} (${got.slice(0, 12)})`,
		);
}

/** Runs `run` once the job's ref is checked; its ref here and on fox-sync always goes after. */
export async function withTestRef<T>(
	top: string,
	j: TestJobSpec,
	run: () => Promise<T>,
): Promise<T> {
	try {
		await checkTestRef(top, j);
		return await run();
	} finally {
		await git(top, ["update-ref", "-d", testRef(j.job)]).catch(() => {});
		await dropTestRef(top, j.job);
	}
}

/**
 * Runs one job in the clone `top`: fetches its ref (only that ref), checks
 * it names `commit`, checks the commit out detached under
 * `stateDir/test-jobs/<job>`, runs the repo's worktree-setup and its
 * `.fox/test-<kind>`. Always removes the worktree, the local ref and
 * the ref on fox-sync after. Throws ("Refused: …" for a ref that is not the
 * job's commit) when the tests could not run.
 */
export async function runTestJob(
	sandbox: Sandbox,
	top: string,
	stateDir: string,
	j: TestJobSpec,
	timeoutMs?: number,
): Promise<TestRunResult> {
	const dir = join(stateDir, "test-jobs");
	const path = join(dir, j.job);
	return withTestRef(top, j, async () => {
		try {
			await mkdir(dir, { recursive: true, mode: 0o700 });
			await git(top, ["worktree", "add", "--detach", path, j.commit]);
			const why = await setupProblem(sandbox, top, path, j.commit, 2000);
			if (why) throw new Error(why);
			return await runTests(sandbox, path, j.kind, j.ticket, {
				files: j.files,
				timeoutMs,
			});
		} finally {
			await dropWorktree(top, path).catch(() => {});
		}
	});
}
