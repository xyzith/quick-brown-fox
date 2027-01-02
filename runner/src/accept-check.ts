import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { git, runLogged } from "./accept.ts";
import { dropWorktree, setupProblem } from "./daily.ts";
import { type Sandbox, withTmp } from "./sandbox.ts";
import { scriptEnv } from "./ticket-run.ts";

/** A repo's optional check of a squash, before its push (FOX-214). */
const CHECK = ".fox/accept-check";
const CHECK_TIMEOUT_MS = 20 * 60_000;
/** Of a failed script's output, what the ticket's event shows (the last). */
const TAIL = 4000;

/** Whether `commit` has the check script. */
export const hasAcceptCheck = (top: string, commit: string) =>
	git(top, ["ls-tree", "--name-only", commit, CHECK]).then((out) => out !== "");

/**
 * Runs the check of the squash `commit` in a temporary worktree of it,
 * after the repo's worktree-setup, both in the sandbox; why it failed, with the last of its
 * output, or undefined when it passed. The worktree is under `stateDir`,
 * never in the checkout (Node would find that one's old node_modules
 * further up), and is always removed. One at a time per repo.
 */
export async function checkMerged(
	sandbox: Sandbox,
	top: string,
	commit: string,
	o: { name: string; stateDir: string; timeoutMs?: number; drainMs?: number },
): Promise<string | undefined> {
	const dir = join(o.stateDir, "accept-check");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, o.name.replace(/[^\w.-]/g, "_"));
	// What a check killed with the runner left behind.
	await dropWorktree(top, path);
	try {
		await git(top, ["worktree", "add", "--detach", path, commit]);
		const setup = await setupProblem(sandbox, top, path, commit, TAIL);
		if (setup) return setup;
		const { code, out } = await withTmp(async (tmp) =>
			runLogged({
				what: "check",
				cwd: path,
				...(await sandbox.script(path, [CHECK], scriptEnv(), tmp)),
				log: `${path}.log`,
				timeoutMs: o.timeoutMs ?? CHECK_TIMEOUT_MS,
				drainMs: o.drainMs,
			}),
		);
		if (code === 0) return undefined;
		return `${CHECK} failed (${code === null ? "killed" : `exit ${code}`}):\n${out.slice(-TAIL)}`;
	} finally {
		await dropWorktree(top, path);
	}
}
