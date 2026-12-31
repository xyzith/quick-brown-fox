import { execFile } from "node:child_process";
import { basename, dirname } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * The arguments of a git the runner runs in `cwd`, maybe a worktree whose
 * files a sandboxed session wrote (FOX-316). A hook may run those (husky's
 * `.husky/_` is among them, others run the repo's scripts), outside the
 * sandbox: no hooks. Only a push keeps them, since git-lfs uploads in one,
 * and runs in the clone itself, where the files are the base's.
 */
export async function gitArgs(cwd: string, args: string[]): Promise<string[]> {
	if (args[0] !== "push")
		return ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args];
	const { stdout } = await run("git", [
		"-C",
		cwd,
		"rev-parse",
		"--path-format=absolute",
		"--git-common-dir",
	]);
	const dir = stdout.trim();
	return ["-C", basename(dir) === ".git" ? dirname(dir) : dir, ...args];
}
