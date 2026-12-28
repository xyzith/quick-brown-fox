import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { isCommit } from "@fox/shared";
import { hasSyncRemote, SYNC_REMOTE } from "./sync.ts";

const run = promisify(execFile);

async function git(cwd: string, args: string[], timeout = 120_000) {
	try {
		const { stdout } = await run("git", ["-C", cwd, ...args], {
			maxBuffer: 10_000_000,
			timeout,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
		return stdout.trim();
	} catch (e) {
		const err = e as { stderr?: string; message: string };
		throw new Error(
			(err.stderr || err.message).trim().split("\n").slice(-3).join(" "),
		);
	}
}

const ancestor = (dir: string, a: string, b: string) =>
	git(dir, ["merge-base", "--is-ancestor", a, b]).then(
		() => true,
		() => false,
	);

/** The commit checked out in `dir`, if it is a git checkout. */
export const headOf = (dir: string): Promise<string | undefined> =>
	git(dir, ["rev-parse", "HEAD"]).then(
		(h) => (isCommit(h) ? h : undefined),
		() => undefined,
	);

export type FollowResult =
	/** The checkout is at `target` now: restart into it. */
	{ ok: true; note: string } | { ok: false; reason: string };

/**
 * Following the hub's version (FOX-68): bring the runner checkout `dir` to
 * the hub's commit `target`, only forward and only to a commit on fox-sync's
 * copy of the branch checked out there (an unsigned hub frame names it, so
 * never an unaccepted hand-in or anything off that line). Already there
 * (a checkout shared with the hub, which its deploy moved): nothing to do.
 * Refused, nothing changed: no fox-sync, a dirty checkout, a detached HEAD,
 * a failed fetch, a target fox-sync's branch lacks, a checkout ahead of it or
 * diverged. npm ci runs when the lock file changed (or no node_modules); if
 * that fails the checkout goes back (and npm ci again, for the old lock).
 */
export async function followHub(
	dir: string,
	target: string,
): Promise<FollowResult> {
	const fail = (reason: string): FollowResult => ({ ok: false, reason });
	if (!isCommit(target)) return fail(`not a commit: ${target}`);
	try {
		const head = await git(dir, ["rev-parse", "HEAD"]);
		if (head === target)
			return { ok: true, note: `${dir} is at ${target.slice(0, 8)} already` };
		if (!(await hasSyncRemote(dir)))
			return fail(`${dir} has no ${SYNC_REMOTE}`);
		const dirty = await git(dir, ["status", "--porcelain", "-uno"]);
		if (dirty) return fail(`${dir} has uncommitted changes`);
		const branch = await git(dir, [
			"symbolic-ref",
			"--short",
			"-q",
			"HEAD",
		]).catch(() => "");
		if (!branch) return fail(`${dir} has a detached HEAD`);
		await git(dir, ["fetch", "-q", "--prune", SYNC_REMOTE]);
		const line = `refs/remotes/${SYNC_REMOTE}/${branch}`;
		if (!(await ancestor(dir, target, line)))
			return fail(`${SYNC_REMOTE}/${branch} has no ${target.slice(0, 8)}`);
		if (!(await ancestor(dir, head, target)))
			return fail(
				`${dir} (${head.slice(0, 8)}) is ahead of or diverged from ${target.slice(0, 8)}`,
			);
		const lockChanged = await git(dir, [
			"diff",
			"--quiet",
			head,
			target,
			"--",
			"package-lock.json",
		]).then(
			() => false,
			() => true,
		);
		await git(dir, ["merge", "--ff-only", "-q", target]);
		const npmCi = () =>
			run("npm", ["ci", "--no-audit", "--no-fund"], {
				cwd: dir,
				timeout: 15 * 60_000,
				maxBuffer: 50_000_000,
			});
		if (lockChanged || !existsSync(join(dir, "node_modules")))
			try {
				await npmCi();
			} catch (e) {
				// npm ci empties node_modules first: put the old ones back too,
				// or the code still running here breaks at its next start.
				await git(dir, ["reset", "-q", "--keep", head]).catch(() => {});
				await npmCi().catch(() => {});
				return fail(
					`npm ci failed, ${dir} back at ${head.slice(0, 8)}: ${(e as Error).message.split("\n")[0]}`,
				);
			}
		return {
			ok: true,
			note: `${dir} moved ${head.slice(0, 8)} → ${target.slice(0, 8)}`,
		};
	} catch (e) {
		return fail((e as Error).message);
	}
}
