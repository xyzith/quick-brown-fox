import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { hookOptions } from "./git-hooks.ts";
import { BIN_REF } from "./manager.ts";
import { isAncestor, isBranchName } from "./worktree.ts";

const run = promisify(execFile);

/** The remote a repo names to say "sync my base from here before a ticket starts". */
export const SYNC_REMOTE = "fox-sync";
const FETCH_TIMEOUT_MS = 120_000;

export type SyncResult =
	| { ok: true; note: string }
	/** `reason` is for the ticket blocker (English). */
	| { ok: false; reason: string };

async function git(
	cwd: string,
	args: string[],
	timeout = 30_000,
): Promise<string> {
	try {
		const { stdout } = await run(
			"git",
			["-C", cwd, ...(await hookOptions(cwd)), ...args],
			{
				maxBuffer: 10_000_000,
				timeout,
				// Never wait on a password or host-key prompt.
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			},
		);
		return stdout.trim();
	} catch (e) {
		const err = e as { stderr?: string; message: string };
		throw new Error((err.stderr || err.message).trim());
	}
}

const lastLines = (s: string) => s.split("\n").slice(-3).join(" ").trim();

/** The branch checked out in `top`; "" on a detached HEAD. */
export const checkedOut = (top: string) =>
	git(top, ["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => "");

/** Whether `top` has the remote that is the repo's canonical copy. */
export const hasSyncRemote = async (top: string) =>
	(await git(top, ["remote"])).split("\n").includes(SYNC_REMOTE);

/**
 * Fetch fox-sync (pruned, so a branch gone there is gone here); throws the
 * last lines of git's error. A ref lock held by a concurrent fetch in the
 * same repo (a start's sync, another hand-in) gets one retry.
 */
export async function fetchSync(top: string) {
	const fetch = () =>
		git(top, ["fetch", "--quiet", "--prune", SYNC_REMOTE], FETCH_TIMEOUT_MS);
	try {
		await fetch().catch(async (e: Error) => {
			if (!/cannot lock ref|\.lock/.test(e.message)) throw e;
			await new Promise((r) => setTimeout(r, 1000));
			await fetch();
		});
	} catch (e) {
		throw new Error(lastLines((e as Error).message));
	}
}

/** The commit `ref` names, "" if none. */
export const commitOf = (top: string, ref: string) =>
	git(top, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]).catch(() => "");

/**
 * Before a ticket starts in `cwd`: if its repo has a remote `fox-sync`, fetch
 * it and fast-forward the checked-out base branch to `fox-sync/<base>`. Fails
 * (the ticket must not start) when the fetch fails, the branches diverged
 * (each has commits the other lacks), or the fast-forward itself fails.
 * No remote, a detached HEAD, no such branch on fox-sync, or local base only
 * ahead of it: nothing to fast-forward, the start goes on.
 */
export async function syncBase(cwd: string): Promise<SyncResult> {
	let top: string;
	try {
		top = await git(cwd, ["rev-parse", "--show-toplevel"]);
	} catch {
		// Not a repo: nothing to sync; the start reports its own error.
		return { ok: true, note: `${cwd} is not a git repo; no sync` };
	}
	if (!(await hasSyncRemote(top)))
		return { ok: true, note: `no ${SYNC_REMOTE} remote in ${top}` };
	const base = await checkedOut(top);
	if (!base)
		return { ok: true, note: `${top} has a detached HEAD; no base to sync` };
	try {
		await fetchSync(top);
	} catch (e) {
		return {
			ok: false,
			reason: `Pre-start sync failed: git fetch ${SYNC_REMOTE} failed (${(e as Error).message})`,
		};
	}
	const remoteRef = `refs/remotes/${SYNC_REMOTE}/${base}`;
	const remote = await commitOf(top, remoteRef);
	if (!remote)
		return { ok: true, note: `${SYNC_REMOTE} has no branch ${base}; no sync` };
	const local = await git(top, ["rev-parse", `refs/heads/${base}`]);
	if (local === remote)
		return { ok: true, note: `${base} is up to date with ${SYNC_REMOTE}` };
	const [ahead, behind] = (
		await git(top, [
			"rev-list",
			"--left-right",
			"--count",
			`refs/heads/${base}...${remoteRef}`,
		])
	)
		.split(/\s+/)
		.map(Number);
	if (ahead && !behind)
		return {
			ok: true,
			note: `${base} is ahead of ${SYNC_REMOTE} by ${ahead}; no fast-forward`,
		};
	if (ahead)
		return {
			ok: false,
			reason: `Pre-start sync failed: local ${base} and ${SYNC_REMOTE} diverged (${ahead} commit(s) only local, ${behind} only on ${SYNC_REMOTE}/${base}); cannot fast-forward`,
		};
	try {
		await git(top, ["merge", "--ff-only", "--quiet", remoteRef]);
	} catch (e) {
		return {
			ok: false,
			reason: `Pre-start sync failed: cannot fast-forward ${base} to ${SYNC_REMOTE}/${base} (${lastLines((e as Error).message)})`,
		};
	}
	return {
		ok: true,
		note: `fast-forwarded ${base} by ${behind} commit(s) from ${SYNC_REMOTE}`,
	};
}

/**
 * The repo top of `repo`, the base a ticket branch there is held to (branch
 * `from`, the one its worktree was made from; by default the branch checked
 * out in `repo`), its commit `at`, and whether another branch is checked out
 * now (`elsewhere`; 驗收 squashes into the checked-out one). Undefined when the
 * base is no local branch (a commit): there is nothing to compare with.
 */
async function baseOf(repo: string, from?: string) {
	const top = await git(repo, ["rev-parse", "--show-toplevel"]);
	const current = await checkedOut(top);
	const base = from ?? current;
	const at = isBranchName(base) && (await commitOf(top, `refs/heads/${base}`));
	if (!at) return;
	return { top, base, at, elsewhere: current !== "" && current !== base };
}

/**
 * Before a hand-in (`ticket status review`): the handed-in `head` must
 * contain the current base: its base (baseOf) and, when the repo has a
 * remote `fox-sync`, freshly fetched `fox-sync/<base>` (on the runner: the base
 * as deployed). Throws, for the session to read, saying which ref to merge
 * first.
 */
export async function requireBase(
	repo: string,
	head: string,
	from?: string,
): Promise<void> {
	const b = await baseOf(repo, from);
	if (!b) return;
	const { top, base } = b;
	if (b.elsewhere) {
		const current = await checkedOut(top);
		throw new Error(
			`${top} has ${current} checked out, not this ticket's base ${base}, and Accept squashes into the checked-out branch. Do not merge ${current}: report a ticket blocker asking the owner to check out ${base} there again (or to say which base this ticket goes into)`,
		);
	}
	const refs: [name: string, ref: string][] = [];
	if (await hasSyncRemote(top)) {
		try {
			await fetchSync(top);
		} catch (e) {
			throw new Error(
				`cannot check that this branch contains the current base: git fetch ${SYNC_REMOTE} failed (${(e as Error).message}). Try ticket status review again later; report a ticket blocker if it keeps failing`,
			);
		}
		refs.push([
			`${SYNC_REMOTE}/${base}`,
			`refs/remotes/${SYNC_REMOTE}/${base}`,
		]);
	}
	refs.push([base, `refs/heads/${base}`]);
	for (const [name, ref] of refs) {
		const at = await commitOf(top, ref);
		if (!at) continue;
		if (!(await isAncestor(top, at, head)))
			throw new Error(
				`this branch does not contain the current base ${name} (${at.slice(0, 12)}): it moved on since (another ticket's Accept), so Accept could conflict: merge ${name} into your branch first (git merge ${name}), resolve any conflicts and commit, run ${BIN_REF} ticket test unit again (no e2e: the daily full test of main covers it), then hand in again`,
			);
	}
}

/**
 * For a come-back the hub calls a conflict fix: the base that `branch` in
 * `repo` lacks, if the branch is still at the commit it was handed in at
 * (`handedIn`: no work since) and its base (baseOf) has moved past it.
 * Undefined otherwise, i.e. not a conflict fix (the whole flow again).
 */
export async function missingBase(
	repo: string,
	branch: string,
	handedIn: string,
	from?: string,
): Promise<string | undefined> {
	const b = await baseOf(repo, from);
	if (!b || b.elsewhere) return;
	const { top, base, at } = b;
	const head = await commitOf(top, `refs/heads/${branch}`);
	if (!head || head !== handedIn) return;
	return (await isAncestor(top, at, head)) ? undefined : base;
}

/**
 * A hand-in (`ticket status review`), after requireBase: push the handed-in
 * branch to the repo's fox-sync, the canonical copy 驗收 reads it from
 * (wherever the ticket ran). Forced: the branch is the ticket's own, and a
 * re-hand-in replaces the last one. No fox-sync → nothing. Throws, for the
 * session to read.
 */
export async function pushHandIn(repo: string, branch: string): Promise<void> {
	if (!isBranchName(branch)) throw new Error(`not a branch name: ${branch}`);
	const top = await git(repo, ["rev-parse", "--show-toplevel"]);
	if (!(await hasSyncRemote(top))) return;
	try {
		await git(
			top,
			["push", "-q", SYNC_REMOTE, `+refs/heads/${branch}:refs/heads/${branch}`],
			FETCH_TIMEOUT_MS,
		);
	} catch (e) {
		throw new Error(
			`cannot hand in: git push ${SYNC_REMOTE} ${branch} failed (${lastLines((e as Error).message)}). Try ticket status review again later; report a ticket blocker if it keeps failing`,
		);
	}
}

const CLONE_TIMEOUT_MS = 10 * 60_000;

/**
 * Clone `url` to `dir` with the remote named fox-sync (FOX-128: a runner
 * clones a listed repo the first time it needs it). A failed clone leaves
 * no directory behind; the error carries git's last lines.
 */
export async function cloneRepo(url: string, dir: string): Promise<void> {
	// Never clean up a directory this clone did not make.
	if (existsSync(dir)) throw new Error(`${dir} already exists`);
	await mkdir(dirname(dir), { recursive: true });
	try {
		await run("git", ["clone", "--origin", SYNC_REMOTE, "--", url, dir], {
			maxBuffer: 10_000_000,
			timeout: CLONE_TIMEOUT_MS,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
	} catch (e) {
		await rm(dir, { recursive: true, force: true });
		const err = e as { stderr?: string; message: string };
		throw new Error(lastLines((err.stderr || err.message).trim()));
	}
}

/** What a remote with commits is refused with (FOX-182). */
export const hasCommitsText = (url: string) =>
	`${url} already has commits: Create empty repo needs an empty repository (make a new one with no README, license or .gitignore)`;

/**
 * 「Create empty repo」 (FOX-182): a new repo `name` at `dir` whose canonical
 * copy is the empty repository at `url`: git init on main, one commit of a
 * README.md naming it, remote fox-sync = `url`, main pushed there (and
 * tracked). Refused, with nothing made, when `dir` exists or `url` already
 * has refs; any other failure removes `dir` again. Errors carry git's last
 * lines.
 */
export async function initRepo(
	name: string,
	url: string,
	dir: string,
): Promise<void> {
	// Never clean up a directory this did not make.
	if (existsSync(dir)) throw new Error(`${dir} already exists`);
	let refs: string;
	try {
		const { stdout } = await run("git", ["ls-remote", "--", url], {
			timeout: FETCH_TIMEOUT_MS,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
		refs = stdout.trim();
	} catch (e) {
		const err = e as { stderr?: string; message: string };
		throw new Error(
			`cannot read ${url}: ${lastLines((err.stderr || err.message).trim())}`,
		);
	}
	if (refs) throw new Error(hasCommitsText(url));
	await mkdir(dir, { recursive: true });
	try {
		await git(dir, ["init", "-q", "-b", "main"]);
		await writeFile(`${dir}/README.md`, `# ${name}\n`);
		await git(dir, ["add", "README.md"]);
		await git(dir, [
			"-c",
			"user.name=fox",
			"-c",
			"user.email=fox@invalid",
			"commit",
			"-q",
			"--no-verify",
			"-m",
			`${name}: initial commit`,
		]);
		await git(dir, ["remote", "add", SYNC_REMOTE, url]);
		await git(dir, ["push", "-q", "-u", SYNC_REMOTE, "main"], FETCH_TIMEOUT_MS);
	} catch (e) {
		await rm(dir, { recursive: true, force: true });
		throw new Error(lastLines((e as Error).message));
	}
}
