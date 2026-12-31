import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import {
	type Repo,
	type RunnerEnv,
	type RunnerId,
	repoDir,
	runnerProblem,
	type SessionCreate,
} from "@fox/shared";
import { hasSyncRemote, SYNC_REMOTE } from "./sync.ts";

const run = promisify(execFile);

/**
 * Why runner `me` refuses a new session, if it does (FOX-44): the page
 * signs the runner it is for, so a hub cannot start one signed create on
 * both runners. One naming no runner (older pages, or nothing online when
 * the page sent it) is taken by whichever runner the hub's order gave it
 * to (FOX-59).
 */
export function createFor(
	c: SessionCreate,
	me: RunnerId | undefined,
): string | undefined {
	if (!c.runner || c.runner === me) return undefined;
	// No id (FOX-126): the page that signed it picked that runner, and an id means nothing to the owner.
	return "This new session is for another runner, not this one: reload the page and try again";
}

/** Why this runner cannot work on repo `name` now (its self-check), if it cannot. */
export function envProblem(
	env: RunnerEnv | undefined,
	name: string,
): string | undefined {
	return runnerProblem(env) ?? env?.repos?.[name];
}

async function executable(p: string): Promise<boolean> {
	try {
		await access(p, constants.X_OK);
		return (await stat(p)).isFile();
	} catch {
		return false;
	}
}

/** Why `bin` (absolute, relative, or a name looked up on PATH) cannot run, or undefined. */
export async function claudeProblem(
	bin: string,
	path = process.env.PATH ?? "",
): Promise<string | undefined> {
	if (bin.includes("/")) {
		if (await executable(bin)) return undefined;
		const st = await stat(bin).catch(() => undefined);
		return st
			? `claude is not executable (CLAUDE_BIN=${bin})`
			: `claude not found (CLAUDE_BIN=${bin} does not exist)`;
	}
	for (const dir of path.split(delimiter))
		if (dir && isAbsolute(dir) && (await executable(join(dir, bin))))
			return undefined;
	return `claude not found (CLAUDE_BIN=${bin}, not on PATH)`;
}

/**
 * Why `dir` cannot take tickets (not there, not a git work tree, no
 * fox-sync remote), or undefined.
 */
export async function repoProblem(dir: string): Promise<string | undefined> {
	const st = await stat(dir).catch(() => undefined);
	if (!st) return `${dir} does not exist`;
	if (!st.isDirectory()) return `${dir} is not a directory`;
	try {
		const { stdout } = await run(
			"git",
			["-C", dir, "rev-parse", "--is-inside-work-tree"],
			{ timeout: 15_000 },
		);
		if (stdout.trim() !== "true") return `${dir} is not a git repo`;
	} catch {
		return `${dir} is not a git repo`;
	}
	return (await hasSyncRemote(dir).catch(() => false))
		? undefined
		: `${dir} has no ${SYNC_REMOTE} remote`;
}

/**
 * Every runner's environment check (FOX-59): claude runs, and every listed
 * repo has a git clone with fox-sync at its place under this home. With
 * `cloneOnUse` (FOX-128: the hub's list) a repo not cloned yet is fine: its
 * first use clones it. `{}` = all good (the status frame then says the
 * check ran and passed).
 */
export async function selfCheck(
	claudeBin: string,
	repos: readonly Repo[],
	home: string,
	cloneOnUse = false,
): Promise<RunnerEnv> {
	const env: RunnerEnv = {};
	const claude = await claudeProblem(claudeBin);
	if (claude) env.claude = claude;
	const bad: Record<string, string> = {};
	for (const r of repos) {
		const dir = repoDir(r, home);
		if (cloneOnUse && !(await stat(dir).catch(() => undefined))) continue;
		const why = await repoProblem(dir);
		if (why) bad[r.name] = why;
	}
	if (Object.keys(bad).length) env.repos = bad;
	return env;
}
