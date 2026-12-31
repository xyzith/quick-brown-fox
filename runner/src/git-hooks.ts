import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** What a sandboxed session can write in a clone's git dir. */
export const SHARED_GIT_DIRS = ["objects", "refs", "logs", "lfs"];

/** The first link anywhere under `dir`, if there is one. */
async function linkUnder(dir: string): Promise<string | undefined> {
	const entries = await readdir(dir, { withFileTypes: true }).catch(
		(e: NodeJS.ErrnoException) => {
			// Another git removes its temp files and empty dirs any time.
			if (e.code === "ENOENT") return [];
			throw e;
		},
	);
	for (const e of entries) {
		const p = join(dir, e.name);
		if (e.isSymbolicLink()) return p;
		const found = e.isDirectory() && (await linkUnder(p));
		if (found) return found;
	}
}

/**
 * Throws when a git dir holds a link. Git makes none there itself, and
 * follows one: a session could have a fetch outside the sandbox write its
 * reflog, refs or packs into any file or directory of the owner's.
 */
async function refuseGitLinks(common: string): Promise<void> {
	const top = await readdir(common, { withFileTypes: true });
	const found = await Promise.all(
		top
			.filter((e) => [...SHARED_GIT_DIRS, "worktrees"].includes(e.name))
			.map((e) => linkUnder(join(common, e.name))),
	);
	const link = found.find(Boolean);
	if (link)
		throw new Error(
			`${link} is a link: git would write through it. Remove it if nothing of yours needs it`,
		);
}

/**
 * The arguments of a git the runner runs in `cwd`, maybe a worktree whose
 * files a sandboxed session wrote (FOX-316). A hook may run those (husky's
 * `.husky/_` is among them, others run the repo's scripts), outside the
 * sandbox: no hooks. Only a push keeps them, since git-lfs uploads in one,
 * and runs in the clone itself, where the files are the base's.
 */
export async function gitArgs(cwd: string, args: string[]): Promise<string[]> {
	const plain = ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args];
	const dir = await run("git", [
		"-C",
		cwd,
		"rev-parse",
		"--path-format=absolute",
		"--git-common-dir",
	]).then(
		(r) => r.stdout.trim(),
		(e) => {
			// Not a repo: git's own error says so, as it does for `args`.
			if (args[0] === "push") throw e;
		},
	);
	if (!dir) return plain;
	await refuseGitLinks(dir);
	if (args[0] !== "push") return plain;
	return ["-C", basename(dir) === ".git" ? dirname(dir) : dir, ...args];
}
