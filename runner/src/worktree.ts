import { execFile, spawn } from "node:child_process";
import { open, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	HEAD_TRAILER,
	type Squash,
	TICKET_TRAILER,
	trailerValue,
} from "@fox/shared";
import { hookOptions } from "./git-hooks.ts";
import { type Sandbox, withTmp } from "./sandbox.ts";

const run = promisify(execFile);

/**
 * `git status` of a checkout a sandboxed session wrote in: never looks into a
 * nested repo, whose config could name a command that git would run out here.
 */
export const STATUS = ["status", "--porcelain", "--ignore-submodules=dirty"];

/** A session's own git worktree, recorded in its meta.json. */
export interface Worktree {
	/** Main repo top level the worktree was added from. */
	repo: string;
	/** Worktree top level. */
	path: string;
	/** Branch created for the session, `fox/<id8>`. */
	branch: string;
	/** What the branch started from and must be merged into before removal. */
	base: string;
	/** Set once the worktree and its branch were removed. */
	removed?: boolean;
}

export type RemoveResult =
	| { removed: true }
	| { removed: false; reason: string };

async function git(cwd: string, ...args: string[]): Promise<string> {
	try {
		const { stdout } = await run(
			"git",
			["-C", cwd, ...(await hookOptions(cwd)), ...args],
			{
				maxBuffer: 10_000_000,
			},
		);
		return stdout.trim();
	} catch (e) {
		const err = e as { stderr?: string; message: string };
		throw new Error(`git ${args[0]}: ${(err.stderr || err.message).trim()}`);
	}
}

/** Refs come from signed commands, but still never let one read as a git option. */
export function isSafeRef(ref: string): boolean {
	return /^[A-Za-z0-9._/@^~-]{1,200}$/.test(ref) && !ref.startsWith("-");
}

/** A branch a manager may hand in: fox/… or another plain ref name. */
export function isBranchName(b: unknown): b is string {
	return (
		typeof b === "string" &&
		/^[A-Za-z0-9._/-]{1,200}$/.test(b) &&
		!b.startsWith("-") &&
		!b.includes("..") &&
		!b.endsWith("/") &&
		!b.endsWith(".lock")
	);
}

/**
 * Adds a worktree at `path` on a new branch `fox/<id8>` from `base` (default:
 * the branch checked out in `cwd`'s repo), or from commit `start` with
 * `base` still the branch it is merged into (FOX-65: a ticket taken over at
 * the last hand-in). Returns it plus the directory claude should start in:
 * the same subdirectory of the repo `cwd` was in.
 */
export async function addWorktree(
	cwd: string,
	id: string,
	path: string,
	base?: string,
	start?: string,
): Promise<{ wt: Worktree; cwd: string }> {
	const repo = await git(cwd, "rev-parse", "--show-toplevel").catch(() => {
		throw new Error(`not a git repo: ${cwd}`);
	});
	let from = base;
	if (from === undefined)
		from = await git(repo, "symbolic-ref", "--short", "-q", "HEAD").catch(() =>
			git(repo, "rev-parse", "HEAD"),
		);
	if (!isSafeRef(from)) throw new Error(`bad base: ${from}`);
	await git(repo, "rev-parse", "--verify", "--quiet", `${from}^{commit}`).catch(
		() => {
			throw new Error(`no such base in ${repo}: ${from}`);
		},
	);
	if (start !== undefined && !/^[0-9a-f]{40}$/.test(start))
		throw new Error(`bad start commit: ${start}`);
	const branch = `fox/${id.slice(0, 8)}`;
	await git(repo, "worktree", "add", "-b", branch, path, start ?? from);
	// Prefix of cwd inside the repo ("" at the top), symlinks resolved by git.
	const sub = await git(cwd, "rev-parse", "--show-prefix");
	return { wt: { repo, path, branch, base: from }, cwd: join(path, sub) };
}

/**
 * A 驗收's squash commit message: its title (squashTitle), then each of the
 * branch's own commit messages (`commits`, oldest first, merges left out).
 */
export const squashMessage = (
	title: string,
	commits: readonly string[] = [],
): string =>
	[title, ...commits.map((m) => m.trim()).filter(Boolean)].join("\n\n");

/**
 * An old squash subject's ticket number: "FOX-N: …", or before FOX-62
 * "Ticket #N: …" (commits already on a base).
 */
const SQUASH_SUBJECT = /^(?:FOX-|Ticket #)(\d+): /;

/**
 * 驗收's squash commits on `base` since `rev` forked from it, each with the
 * handed-in commit it holds: only those commits can hold `rev`'s work. The fork is where
 * `rev`'s own first-parent line leaves `base`, so a branch that merged the
 * base in (as a hand-in must) still reaches a squash that came in with it
 * (a prerequisite it had merged before that one's 驗收). Only `base`'s own
 * line (first parent) counts, and only commits a ticket has recorded
 * (`squashes`, from the hub) or, from before tickets did, ones shaped like
 * that 驗收's squash (`FOX-N: …`, or before FOX-62 `Ticket` + `#N: …`, with
 * the trailers `Fox-Ticket` (the same N) and `Fox-Head`).
 */
async function squashesOn(
	repo: string,
	rev: string,
	base: string,
	squashes: readonly Squash[],
): Promise<Squash[]> {
	const own = await git(
		repo,
		"rev-list",
		"--first-parent",
		rev,
		"--not",
		base,
	).catch(() => "");
	const oldest = own.split("\n").filter(Boolean).at(-1);
	const fork = oldest
		? await git(repo, "rev-parse", "-q", "--verify", `${oldest}^`).catch(
				() => "",
			)
		: "";
	const ticketOf = trailerValue(TICKET_TRAILER, "%x20");
	const headOf = trailerValue(HEAD_TRAILER, "%x20");
	const out = await git(
		repo,
		"log",
		"--first-parent",
		`--format=%H%x1f%s%x1f${ticketOf}%x1f${headOf}%x1e`,
		fork ? `${fork}..${base}` : `${rev}..${base}`,
	).catch(() => "");
	const recorded = new Map(squashes.map((s) => [s.commit, s]));
	return out.split("\x1e").flatMap((rec) => {
		const [commit, subject, ticket, head] = rec.trim().split("\x1f");
		const known = recorded.get(commit);
		if (known) return [known];
		return ticket &&
			SQUASH_SUBJECT.exec(subject ?? "")?.[1] === ticket &&
			/^[0-9a-f]{40,64}$/.test(head ?? "")
			? [{ commit, head }]
			: [];
	});
}

/**
 * The commit that brought `head` into `base`: `head` itself when it was
 * merged (every later hand-in holds it then), else the oldest squash of it
 * or of a later commit it is part of (another ticket's branch may hold it
 * too). Undefined if none can be told.
 */
export async function commitOnBase(
	repo: string,
	head: string,
	base: string,
	squashes: readonly Squash[],
): Promise<string | undefined> {
	if (await isAncestor(repo, head, base)) return head;
	const newestFirst = await squashesOn(repo, head, base, squashes);
	for (const s of newestFirst.reverse())
		if (s.head === head || (await isAncestor(repo, head, s.head)))
			return s.commit;
}

export const isAncestor = (repo: string, a: string, b: string) =>
	git(repo, "merge-base", "--is-ancestor", a, b).then(
		() => true,
		() => false,
	);

/**
 * The ref to check a worktree's branch against: its base, or, when that is
 * gone (a worker's base was the lead's branch, removed after 驗收), the
 * branch checked out in `repo`, where 驗收 squashes. Undefined if neither.
 */
async function effectiveBase(repo: string, base: string) {
	if (
		await git(repo, "rev-parse", "--verify", "-q", `${base}^{commit}`).catch(
			() => "",
		)
	)
		return base;
	const checkedOut = await git(
		repo,
		"symbolic-ref",
		"--short",
		"-q",
		"HEAD",
	).catch(() => "");
	return checkedOut && checkedOut !== base ? checkedOut : undefined;
}

/**
 * `rev`'s own commits as git revision arguments: those neither in `base`
 * nor in a handed-in head 驗收 squashed onto it since `rev` forked
 * (squashesOn; only heads still in the repo, gc may have pruned one).
 * The one definition for inBase, 全部關閉's `ahead` and a squash's body.
 */
export async function ownCommits(
	repo: string,
	rev: string,
	base: string,
	squashes: readonly Squash[],
): Promise<string[]> {
	const named = (await squashesOn(repo, rev, base, squashes)).map(
		(s) => s.head,
	);
	const heads = named.length
		? (await git(repo, "rev-list", "--no-walk", "--ignore-missing", ...named))
				.split("\n")
				.filter(Boolean)
		: [];
	return [rev, "--not", base, ...heads];
}

/** How many commits on `branch` are neither in `base` nor in a head 驗收 squashed onto it; NaN if git fails. */
async function outside(
	repo: string,
	branch: string,
	base: string,
	squashes: readonly Squash[],
) {
	// A missing branch is an error, not 0.
	const range = await ownCommits(repo, branch, base, squashes);
	return Number(
		await git(repo, "rev-list", "--count", ...range).catch(() => "NaN"),
	);
}

/**
 * Whether everything on `branch` is in `base` (see effectiveBase): merged
 * into it, or part of a handed-in commit a 驗收 squashed onto it (a
 * worker's branch merged into the ticket's counts too). `squashes`: what the
 * hub has recorded for the repo; empty (the hub is away), only old
 * squashes, which name their hand-in themselves, are recognised.
 */
export async function inBase(
	repo: string,
	branch: string,
	base: string,
	squashes: readonly Squash[],
): Promise<boolean> {
	const b = await effectiveBase(repo, base);
	return b !== undefined && (await outside(repo, branch, b, squashes)) === 0;
}

/**
 * Removes the worktree and its branch only when nothing would be lost: no
 * uncommitted or untracked files, and the branch is in its base (inBase).
 * Otherwise keeps both and says why.
 */
export async function removeWorktree(
	wt: Worktree,
	squashes: readonly Squash[] = [],
): Promise<RemoveResult> {
	if (wt.removed) return { removed: true };
	if (!(await stat(wt.path).catch(() => undefined)))
		return { removed: false, reason: `worktree is gone: ${wt.path}` };
	const dirty = await git(wt.path, ...STATUS);
	if (dirty)
		return {
			removed: false,
			reason: `uncommitted changes in ${wt.path}:\n${dirty.split("\n").slice(0, 10).join("\n")}`,
		};
	if (!(await inBase(wt.repo, wt.branch, wt.base, squashes)))
		return {
			removed: false,
			reason: `${wt.branch} is not in ${wt.base} (neither merged nor squashed in by Accept)`,
		};
	await git(wt.repo, "worktree", "remove", wt.path);
	// In base was checked above; -d would check HEAD instead.
	await git(wt.repo, "branch", "-D", wt.branch);
	return { removed: true };
}

/**
 * Removes the worktree and its branch whatever is in them (FOX-65: a
 * session of a ticket the owner moved to another runner; its work is
 * on fox-sync or given up).
 */
export async function discardWorktree(wt: Worktree): Promise<void> {
	if (wt.removed) return;
	// The repo is gone (a temp demo repo): its branch went with it, and only
	// the dir is left.
	if (!(await stat(wt.repo).catch(() => undefined))) {
		await rm(wt.path, { recursive: true, force: true });
		return;
	}
	if (await stat(wt.path).catch(() => undefined))
		await git(wt.repo, "worktree", "remove", "--force", wt.path);
	else await git(wt.repo, "worktree", "prune").catch(() => "");
	await git(wt.repo, "branch", "-D", wt.branch).catch(() => "");
}

/**
 * Force-removes a worktree's dir, changes and all, keeping its branch
 * (FOX-108's cleanup: committed work stays on the branch). The repo gone or
 * git refusing, the dir is deleted and the repo's worktree list pruned.
 * True if a dir was there.
 */
export async function dropWorktreeDir(wt: Worktree): Promise<boolean> {
	if (wt.removed || !(await stat(wt.path).catch(() => undefined))) return false;
	try {
		await git(wt.repo, "worktree", "remove", "--force", "--force", wt.path);
	} catch {
		await rm(wt.path, { recursive: true, force: true });
		await git(wt.repo, "worktree", "prune").catch(() => "");
	}
	return true;
}

/** What closing would leave behind: uncommitted files and commits not in base. */
export async function worktreeStatus(
	wt: Worktree,
	squashes: readonly Squash[] = [],
): Promise<{ dirty: string[]; ahead: number; missing?: boolean }> {
	if (wt.removed) return { dirty: [], ahead: 0 };
	if (!(await stat(wt.path).catch(() => undefined)))
		return { dirty: [], ahead: 0, missing: true };
	const porcelain = await git(wt.path, ...STATUS);
	const base = (await effectiveBase(wt.repo, wt.base)) ?? wt.base;
	// Commits squashed in by 驗收 would not be lost.
	const ahead = await outside(wt.repo, wt.branch, base, squashes);
	return {
		dirty: porcelain ? porcelain.split("\n") : [],
		ahead: Number.isFinite(ahead) ? ahead : 0,
	};
}

/** Committed in a repo: run in each new worktree before claude starts. */
export const SETUP_SCRIPT = ".fox/worktree-setup";
const SETUP_TIMEOUT_MS = 15 * 60_000;

export type SetupResult =
	| { ran: false }
	| { ran: true; code: number | null; timedOut: boolean };

/**
 * Runs `<worktree>/.fox/worktree-setup` with bash, if the repo has one
 * (e.g. `npm ci`, `cp "$FOX_MAIN_REPO/.env" .`), in the sandbox. Output
 * goes to `logPath`.
 */
export async function runSetup(
	sandbox: Sandbox,
	wt: Worktree,
	logPath: string,
	timeoutMs = SETUP_TIMEOUT_MS,
): Promise<SetupResult> {
	const script = join(wt.path, SETUP_SCRIPT);
	if (!(await stat(script).catch(() => undefined))?.isFile())
		return { ran: false };
	const env = { ...process.env };
	for (const k of Object.keys(env)) if (k.startsWith("FOX_")) delete env[k];
	Object.assign(env, {
		FOX_MAIN_REPO: wt.repo,
		FOX_WORKTREE: wt.path,
		FOX_BRANCH: wt.branch,
		FOX_BASE: wt.base,
	});
	const log = await open(logPath, "a", 0o600);
	const run = async (tmp: string): Promise<SetupResult> => {
		const boxed = await sandbox.script(wt.path, [script], env, tmp);
		const child = spawn(boxed.bin, boxed.args, {
			cwd: wt.path,
			env: boxed.env,
			detached: true,
			stdio: ["ignore", log.fd, log.fd],
		});
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				if (child.pid) process.kill(-child.pid, "SIGKILL");
			} catch {}
		}, timeoutMs);
		const code = await new Promise<number | null>((resolve) => {
			child.once("error", () => resolve(null));
			child.once("exit", (c) => resolve(c));
		});
		clearTimeout(timer);
		return { ran: true, code, timedOut };
	};
	try {
		return await withTmp(run);
	} finally {
		await log.close();
	}
}
