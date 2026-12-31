import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * git options for a git the runner runs in `cwd`. A relative
 * `core.hooksPath` (husky's `.husky/_`) names files of the worktree, which a
 * sandboxed session may have written: no hooks then, they would run outside
 * its sandbox (FOX-316). The clone's own hooks stay on (git-lfs needs them).
 */
export async function hookOptions(cwd: string): Promise<string[]> {
	const path = await run("git", [
		"-C",
		cwd,
		"config",
		"--type=path",
		"core.hooksPath",
	]).then(
		(r) => r.stdout.trim(),
		// Not set (exit 1), or no such dir: then the git itself fails too.
		() => "",
	);
	return path && !isAbsolute(path) ? ["-c", "core.hooksPath=/dev/null"] : [];
}
