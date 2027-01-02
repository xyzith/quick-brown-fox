import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { type ArtifactPaths, MAX_MERGE_FILES, type Squash } from "@fox/shared";
import { gitArgs } from "./git-hooks.ts";
import type { Boxed } from "./sandbox.ts";
import { fetchSync, hasSyncRemote, SYNC_REMOTE } from "./sync.ts";
import {
	commitOnBase,
	inBase,
	isBranchName,
	ownCommits,
	STATUS,
	squashMessage,
} from "./worktree.ts";

const run = promisify(execFile);

/** How long a repo's deploy script may run after an accepted squash. */
const DEPLOY_TIMEOUT_MS = 20 * 60_000;

/** git where a non-zero exit is an answer, not an error: code and raw output. */
async function gitExit(
	cwd: string,
	args: string[],
	timeout = 60_000,
	input?: string,
) {
	try {
		const p = run("git", await gitArgs(cwd, args), {
			maxBuffer: 10_000_000,
			timeout,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
		if (input !== undefined) {
			// git exiting before it reads stdin is its own error, not EPIPE's.
			p.child.stdin?.on("error", () => {});
			p.child.stdin?.end(input);
		}
		const { stdout } = await p;
		return { code: 0 as number | null, out: stdout, err: "" };
	} catch (e) {
		const x = e as { code?: unknown; stdout?: string; stderr?: string };
		return {
			code: typeof x.code === "number" ? x.code : null,
			out: x.stdout ?? "",
			err: (x.stderr || (e as Error).message).trim(),
		};
	}
}

export async function git(
	cwd: string,
	args: string[],
	timeout = 60_000,
	input?: string,
) {
	const r = await gitExit(cwd, args, timeout, input);
	if (r.code !== 0) throw new Error(r.err);
	return r.out.trim();
}

/** A git error's first lines, on one line, for a note. */
const firstLines = (e: unknown) =>
	(e as Error).message.split("\n").slice(0, 6).join(" ");

/**
 * What a manager hands in with `ticket status review --branch B`: the
 * commit B points at in `repo`. Refused if B does not exist or is the
 * branch checked out there (the work must be on its own branch).
 */
export async function deliveryHead(repo: string, branch: string) {
	if (!isBranchName(branch)) throw new Error(`not a branch name: ${branch}`);
	const top = await git(repo, ["rev-parse", "--show-toplevel"]);
	const current = await git(top, [
		"symbolic-ref",
		"--short",
		"-q",
		"HEAD",
	]).catch(() => "");
	if (branch === current)
		throw new Error(
			`${branch} is the checked-out base of ${top}; hand in the branch with the ticket's work`,
		);
	const head = await git(top, [
		"rev-parse",
		"--verify",
		"-q",
		`refs/heads/${branch}^{commit}`,
	]).catch(() => "");
	if (!head) throw new Error(`no branch ${branch} in ${top}`);
	return head;
}

/** `git status --porcelain` of a worktree (first lines), "" when clean. */
export async function worktreeDirty(path: string): Promise<string> {
	const out = await git(path, STATUS);
	return out.split("\n").filter(Boolean).slice(0, 10).join("\n");
}

/**
 * How the reason of a 驗收 that hit a merge conflict starts (isConflictNote
 * reads it back, also from notes in hub.db; so it still says merge, though
 * 驗收 squashes since #41).
 */
const conflictHead = (base: string) =>
	`merge into ${base} conflicted, cancelled`;

// The old wording (before FOX-89) is still read: it stays in hub.db.
const CONFLICT_NOTE =
	/^(?:Accept failed: merge into \S+ conflicted, cancelled|驗收失敗：merge 進 \S+ 有衝突，已取消)/;
/** Whether a hub note on a 驗收 (「Accept failed: 」 + the reason) is the one for a merge conflict. */
export const isConflictNote = (note: string) => CONFLICT_NOTE.test(note);

/** How 驗收 notes say the branch is in the base (isMergedNote reads it back). */
export const mergedText = (
	branch: string,
	m: Extract<AcceptResult, { ok: true }>,
) =>
	m.already
		? `${branch} is already in ${m.base}`
		: `${branch} squashed into ${m.base} (${m.merged.slice(0, 8)})`;
// 「已 merge 進」 is how notes said it before #41's squash, Chinese before FOX-89.
const MERGED_NOTE =
	/^(?:Accept(?: failed)?: \S+ (?:is already in \S+|squashed into \S+ \()|驗收(失敗)?：\S+ (已經在 \S+ 裡|已 (merge|squash) 進 \S+（))/;
/** Whether a hub note on a 驗收 says the branch got merged (mergedText). */
export const isMergedNote = (note: string) => MERGED_NOTE.test(note);

export interface AcceptInput {
	/** The squash commit's title (squashTitle); none = the hand-in gave no description. */
	title?: string;
	/** This runner's checkout of the repo; its checked-out branch is what gets the squash. */
	repo: string;
	branch: string;
	/** The commit the manager handed in; the branch must still point at it. */
	head: string;
	/** The squash commits the hub knows for the repo. */
	squashes: readonly Squash[];
	/**
	 * Tells the hub of the squash commit before the base moves to it, so an
	 * Accept cut off at any point after is recognised by the next one. Throws
	 * → nothing changed.
	 */
	record: (commit: string) => Promise<unknown>;
}

export type AcceptResult =
	| { ok: true; already: false; merged: string; base: string }
	/** `merged`: the commit on the base that holds it; absent = it cannot be told. */
	| { ok: true; already: true; merged?: string; base: string }
	/**
	 * `reason` is shown on the ticket (English). `conflict`: merging into
	 * `base` would conflict on `files`; nothing changed.
	 */
	| {
			ok: false;
			reason: string;
			conflict?: { base: string; files: string[] };
	  };

/** The note on a conflicted 驗收 that sends the ticket back by itself (#35). */
export const conflictBackText = (base: string, files: string[]) =>
	`Accept: ${conflictHead(base)} (nothing changed; conflicting files: ${files.join(", ") || "(unknown)"}): the ticket goes back to its session for a conflict fix`;

const CONFLICT_BACK =
	/^review → ready: (?:Accept: merge into \S+ conflicted, cancelled|驗收：merge 進 \S+ 有衝突，已取消)/;
/** Whether a hub event is the runner's conflict return (conflictBackText on review → ready). */
export const isConflictBack = (e: { by: string; kind: string; text: string }) =>
	e.by === "runner" && e.kind === "status" && CONFLICT_BACK.test(e.text);

const queues = new Map<string, Promise<unknown>>();
/** Runs `f` after every earlier one with the same key has settled. */
export function oneAtATime<T>(key: string, f: () => Promise<T>): Promise<T> {
	const run = (queues.get(key) ?? Promise.resolve()).then(f, f);
	const tail = run.catch(() => {});
	queues.set(key, tail);
	void tail.then(() => {
		if (queues.get(key) === tail) queues.delete(key);
	});
	return run;
}

/** What a 驗收 or a merge check works from: a ticket's hand-in. */
type HandIn = Pick<AcceptInput, "repo" | "branch" | "head">;

/** This runner's checkout of the repo and the branch checked out there, or why not. */
async function checkout(
	repo: string,
): Promise<{ top: string; base: string } | string> {
	let top: string;
	try {
		top = await git(repo, ["rev-parse", "--show-toplevel"]);
	} catch (e) {
		return `The repo cannot be used: ${(e as Error).message}`;
	}
	const base = await git(top, ["symbolic-ref", "--short", "-q", "HEAD"]).catch(
		() => "",
	);
	if (!base) return `${top} has a detached HEAD: no branch to merge into`;
	return { top, base };
}

/**
 * This runner's checkout of the repo and the branch checked out there (the
 * base a merge goes into), with the handed-in branch still at the head
 * handed in. With a remote fox-sync (the canonical copy every hand-in is
 * pushed to, wherever the ticket ran) the branch is read from there, into
 * a ref of its own that is dropped at once (only the commit stays; a
 * ticket's branch may be checked out in its worktree here and cannot be
 * fetched into), together with fox-sync's base (`synced`: where the base is
 * now, for a merge check); the local branch, if there is one, must agree.
 * Without fox-sync, the local branch. Returns why not.
 */
async function handedInCheckout(
	a: HandIn,
): Promise<{ top: string; base: string; synced?: string } | string> {
	const c = await checkout(a.repo);
	if (typeof c === "string") return c;
	const { top, base } = c;
	if (!isBranchName(a.branch)) return `Bad branch name: ${a.branch}`;
	const ref = `refs/heads/${a.branch}`;
	const read = (at: string) =>
		git(top, ["rev-parse", "--verify", "-q", `${at}^{commit}`]).catch(() => "");
	const moved = (now: string, where = "") =>
		`Branch ${a.branch}${where} changed after the hand-in (handed in ${a.head.slice(0, 8)}, now ${now.slice(0, 8)}): press Send back and the ticket's session hands it in again`;
	try {
		if (!(await hasSyncRemote(top))) {
			const now = await read(ref);
			if (!now) return `Branch ${a.branch} not found`;
			return now === a.head ? c : moved(now);
		}
		const into = `refs/fox-check/${a.branch}`;
		const baseRef = `refs/remotes/${SYNC_REMOTE}/${base}`;
		// One fetch per repo at a time: two fetches of one ref clash on its
		// lock. Into a ref of its own (FETCH_HEAD is shared with every other
		// fetch).
		const now = await oneAtATime(top, async () => {
			const f = await gitExit(
				top,
				["fetch", "-q", SYNC_REMOTE, `+${ref}:${into}`],
				180_000,
			);
			if (f.code !== 0 && /couldn't find remote ref/.test(f.err)) return "";
			if (f.code !== 0)
				throw new Error(
					`Fetching the branch from ${SYNC_REMOTE} failed: ${f.err}`,
				);
			const at = await read(into);
			await git(top, ["update-ref", "-d", into]).catch(() => {});
			// Its base as fox-sync has it now (none there is no error): a stale
			// one would give a merge check a wrong answer.
			const fetchBase = () =>
				gitExit(
					top,
					["fetch", "-q", SYNC_REMOTE, `+refs/heads/${base}:${baseRef}`],
					180_000,
				);
			let b = await fetchBase();
			// A ticket start's sync may hold that ref's lock: once more.
			if (b.code !== 0 && /cannot lock ref|\.lock/.test(b.err)) {
				await new Promise((r) => setTimeout(r, 1000));
				b = await fetchBase();
			}
			if (b.code !== 0 && !/couldn't find remote ref/.test(b.err))
				throw new Error(
					`Fetching ${base} from ${SYNC_REMOTE} failed: ${b.err}`,
				);
			return at;
		});
		if (!now) return `Branch ${a.branch} not found on ${SYNC_REMOTE}`;
		if (now !== a.head) return moved(now, ` (on ${SYNC_REMOTE})`);
		const local = await read(ref);
		if (local && local !== a.head) return moved(local, " (local)");
		const synced = await read(baseRef);
		return { ...c, ...(synced && { synced }) };
	} catch (e) {
		return (e as Error).message;
	}
}

/**
 * Which of `paths` (from the repo's root) are on the repo's base now
 * (FOX-323): fox-sync's, fetched first, else the checkout's HEAD. Throws when
 * that cannot be told.
 */
export async function pathsOnBase(
	repo: string,
	paths: string[],
): Promise<ArtifactPaths> {
	const c = await checkout(repo);
	if (typeof c === "string") throw new Error(c);
	const { top, base } = c;
	let ref = "HEAD";
	if (await hasSyncRemote(top)) {
		ref = `refs/remotes/${SYNC_REMOTE}/${base}`;
		await oneAtATime(top, () => fetchSync(top));
	}
	return pathsIn(
		top,
		await git(top, ["rev-parse", "--verify", `${ref}^{commit}`]),
		paths,
	);
}

/** Which of `paths` (from the repo's root) are in `commit`. */
export async function pathsIn(
	top: string,
	commit: string,
	paths: string[],
): Promise<ArtifactPaths> {
	if (!paths.length) return { there: [], gone: [] };
	// One answer line per path, in order; "." is the root's own tree.
	const out = await git(
		top,
		["cat-file", "--batch-check"],
		60_000,
		paths.map((p) => `${commit}:${p === "." ? "" : p}\n`).join(""),
	);
	const lines = out.split("\n");
	if (lines.length !== paths.length)
		throw new Error(`git cat-file answered ${lines.length} of ${paths.length}`);
	const gone = (i: number) => lines[i].endsWith(" missing");
	return {
		there: paths.filter((_, i) => !gone(i)),
		gone: paths.filter((_, i) => gone(i)),
	};
}

/**
 * What merging `head` into the commit `onto` gives: `git merge-tree
 * --write-tree`, which touches neither the checkout, the index nor any ref
 * (it only adds objects). `files` = the paths that conflict, [] = `tree` is
 * the clean result.
 */
async function trialMerge(
	top: string,
	onto: string,
	head: string,
): Promise<{ tree: string; files: string[] } | { error: string }> {
	// Exit 1 is both "conflicts" and some errors: only stdout that starts
	// with the result tree's id is a result.
	const r = await gitExit(
		top,
		[
			"-c",
			"core.quotePath=false",
			"merge-tree",
			"--write-tree",
			"--name-only",
			"--no-messages",
			"-z",
			onto,
			head,
		],
		120_000,
	);
	const [tree, ...rest] = r.out.split("\0");
	if ((r.code !== 0 && r.code !== 1) || !/^[0-9a-f]{40,64}$/.test(tree ?? ""))
		return { error: `merge-tree failed: ${r.err || `exit ${r.code}`}` };
	const files =
		r.code === 0
			? []
			: [...new Set(rest.filter(Boolean))].slice(0, MAX_MERGE_FILES);
	// A conflict that names no path is no answer, never "clean".
	if (r.code === 1 && !files.length)
		return { error: "merge-tree reported a conflict but named no file" };
	return { tree, files };
}

export type MergeCheckResult =
	| { ok: true; base: string; baseHead: string; files: string[] }
	| { ok: false; reason: string };

/**
 * What 驗收 would get if it merged the handed-in commit into the repo's base
 * now (#34), see trialMerge. The base is fox-sync's, fetched with the
 * hand-in (FOX-68: whichever runner checks, its own clone may be behind),
 * else the branch checked out in `repo`. `files` = the paths that would
 * conflict, [] = a clean merge.
 */
export async function checkMerge(a: HandIn): Promise<MergeCheckResult> {
	const fail = (reason: string): MergeCheckResult => ({ ok: false, reason });
	const c = await handedInCheckout(a);
	if (typeof c === "string") return fail(c);
	const { top, base } = c;
	let baseHead: string;
	try {
		baseHead =
			c.synced ?? (await git(top, ["rev-parse", "--verify", "HEAD^{commit}"]));
	} catch (e) {
		return fail((e as Error).message);
	}
	const t = await trialMerge(top, baseHead, a.head);
	if ("error" in t) return fail(t.error);
	return { ok: true, base, baseHead, files: t.files };
}

/**
 * Squash an accepted ticket's handed-in commit onto the branch checked out
 * in `repo`: one commit with one parent (squashMessage), told to `record`
 * first. Already in → nothing to do (an accept retried after a failed deploy;
 * see inBase, which also knows an older 驗收's merge commit). Refused when the checkout is dirty, the
 * branch moved since it was handed in, or the squash conflicts (cancelled,
 * nothing changes).
 */
export async function mergeTicket(a: AcceptInput): Promise<AcceptResult> {
	const fail = (reason: string): AcceptResult => ({ ok: false, reason });
	// Already in: nothing to fetch or check (a retry after a failed push or
	// deploy, when the branch may be gone from fox-sync already).
	const pre = await checkout(a.repo);
	if (typeof pre === "string") return fail(pre);
	const known = await git(pre.top, ["cat-file", "-e", `${a.head}^{commit}`])
		.then(() => true)
		.catch(() => false);
	if (known && (await inBase(pre.top, a.head, "HEAD", a.squashes)))
		return {
			ok: true,
			merged: await commitOnBase(pre.top, a.head, "HEAD", a.squashes),
			already: true,
			base: pre.base,
		};
	const c = await handedInCheckout(a);
	if (typeof c === "string") return fail(c);
	const { top, base } = c;
	if (!a.title)
		return fail(
			"The hand-in has no description for its commit: press Send back and the ticket's session hands it in again with one",
		);
	const dirty = await git(top, ["status", "--porcelain"]);
	if (dirty)
		return fail(
			`${top} has uncommitted changes; commit or clean them before Accept:\n${dirty.split("\n").slice(0, 10).join("\n")}`,
		);
	// The commit is made beside the checkout and the base moves to it last,
	// so whatever fails before that leaves nothing to undo.
	try {
		const onto = await git(top, ["rev-parse", "HEAD"]);
		const t = await trialMerge(top, onto, a.head);
		if ("error" in t) throw new Error(t.error);
		if (t.files.length)
			return {
				ok: false,
				reason: `${conflictHead(base)} (nothing changed); conflicting files: ${t.files.join(", ")}. Press Send back and the ticket's session merges ${base} into its branch, resolves the conflicts and hands it in again`,
				conflict: { base, files: t.files },
			};
		// The branch's own commit messages, oldest first: not those that came
		// in by merging the base or another hand-in squashed onto it (a
		// prerequisite's branch merged in), nor merges.
		const commits = (
			await git(top, [
				"log",
				"--reverse",
				"--topo-order",
				"--no-merges",
				"--format=%B%x1e",
				...(await ownCommits(top, a.head, onto, a.squashes)),
			])
		).split("\x1e");
		// Empty when the base already has the same changes: still the record.
		// The message on stdin: the branch's messages can outgrow one argument.
		const merged = await git(
			top,
			["commit-tree", t.tree, "-p", onto, "-F", "-"],
			60_000,
			squashMessage(a.title, commits),
		);
		await a.record(merged);
		await git(top, ["merge", "-q", "--ff-only", merged]);
		return { ok: true, merged, already: false, base };
	} catch (e) {
		return fail(`squash into ${base} failed, cancelled: ${firstLines(e)}`);
	}
}

export type PublishResult =
	/** `pushed`: the base went to fox-sync; false = the repo has no fox-sync. */
	| { ok: true; pushed: boolean; note?: string }
	/** `rejected`: fox-sync refused it because its base moved on meanwhile. */
	| { ok: false; reason: string; rejected?: boolean };

/**
 * After an accepted squash: push the base to the repo's fox-sync (its
 * canonical copy; a plain push, never forced), then delete the handed-in
 * branch there. A failed push fails the 驗收 (no deploy; pressing 驗收 again
 * pushes again); a failed delete is only a note. No fox-sync → nothing.
 */
export async function publishBase(
	repo: string,
	base: string,
	branch: string,
): Promise<PublishResult> {
	const top = await git(repo, ["rev-parse", "--show-toplevel"]);
	if (!(await hasSyncRemote(top))) return { ok: true, pushed: false };
	const push = await gitExit(
		top,
		["push", "-q", SYNC_REMOTE, `refs/heads/${base}:refs/heads/${base}`],
		180_000,
	);
	if (push.code !== 0)
		return {
			ok: false,
			reason: `push of ${base} to ${SYNC_REMOTE} failed: ${push.err.split("\n").slice(0, 6).join(" ")}`,
			// Refused, or the ref moved between the push's read and its update.
			...(/\[rejected\]|non-fast-forward|fetch first|failed to update ref/.test(
				push.err,
			) && {
				rejected: true,
			}),
		};
	if (!isBranchName(branch) || branch === base)
		return { ok: true, pushed: true };
	const why = await deleteSyncBranch(top, branch);
	if (why)
		return {
			ok: true,
			pushed: true,
			note: `deleting branch ${branch} on ${SYNC_REMOTE} failed: ${why}`,
		};
	return { ok: true, pushed: true };
}

/**
 * Deletes `branch` on the checkout's fox-sync; why that failed, or
 * undefined. Already gone (a retried 驗收 or cleanup) is what was wanted.
 */
export async function deleteSyncBranch(
	top: string,
	branch: string,
): Promise<string | undefined> {
	const del = await gitExit(
		top,
		["push", "-q", SYNC_REMOTE, "--delete", `refs/heads/${branch}`],
		180_000,
	);
	if (del.code === 0 || /remote ref does not exist/.test(del.err)) return;
	return del.err.split("\n").slice(0, 3).join(" ");
}

/**
 * Takes the squash `commit` off the local base again, if it is its top
 * commit: for its check, or because fox-sync refused the push (FOX-68:
 * another runner's 驗收 pushed first), so the base can be brought up to
 * fox-sync's and the squash made again. Anything else on top is left alone:
 * false.
 */
export async function dropSquash(
	repo: string,
	commit: string,
): Promise<boolean> {
	const top = await git(repo, ["rev-parse", "--show-toplevel"]);
	const [head, ...parents] = (
		await git(top, ["rev-list", "--parents", "-n", "1", "HEAD"])
	).split(" ");
	if (head !== commit || parents.length !== 1) return false;
	await git(top, ["reset", "-q", "--keep", "HEAD~1"]);
	return true;
}

/**
 * Puts a squash that was taken off for its check (FOX-214) back on the
 * checked-out `base`; false when the base moved on meanwhile (a ticket
 * start's sync), so the squash must be made and checked again.
 */
export async function restoreSquash(
	repo: string,
	base: string,
	commit: string,
): Promise<boolean> {
	const c = await checkout(repo);
	if (typeof c === "string" || c.base !== base) return false;
	const r = await gitExit(c.top, ["merge", "-q", "--ff-only", commit]);
	return r.code === 0;
}

export type DeployResult = {
	ok: boolean;
	code: number | null;
	tail: string;
	log: string;
};

/**
 * Run a repo's deploy script (FOX-128: its text from the hub's signed repo
 * settings) with bash in the checkout after a merge. The script is written
 * next to its log, `<stateDir>/deploys/ticket-<n>.{sh,log}`; the result
 * carries the log's last lines.
 */
export async function runDeploy(
	repo: string,
	script: string,
	ticket: number,
	stateDir: string,
	timeoutMs = DEPLOY_TIMEOUT_MS,
	drainMs?: number,
): Promise<DeployResult> {
	const logDir = join(stateDir, "deploys");
	const top = await git(repo, ["rev-parse", "--show-toplevel"]);
	await mkdir(logDir, { recursive: true, mode: 0o700 });
	const file = join(logDir, `ticket-${ticket}.sh`);
	await writeFile(file, script, { mode: 0o600 });
	const log = join(logDir, `ticket-${ticket}.log`);
	const { code, out } = await runLogged({
		what: "deploy",
		cwd: top,
		bin: "bash",
		args: [file],
		env: {
			...process.env,
			FOX_TICKET: String(ticket),
			// The runner's state dir, for a repo's deploy that wants it (Quick Brown Fox's
			// does not: its runners follow the hub, FOX-74).
			FOX_RUNNER_STATE: stateDir,
		},
		log,
		timeoutMs,
		drainMs,
	});
	const tail = out.split("\n").slice(-15).join("\n");
	return { ok: code === 0, code, tail, log };
}

/** How much of a script's output runLogged returns (the last bytes). */
const OUT_BYTES = 20_000;

/**
 * How long after a script's end its output may still be on its way to the
 * log. Short: what it left running may write meanwhile, and would push the
 * script's own last lines out of the tail.
 */
const DRAIN_MS = 500;

/**
 * Runs a script (`bin args`) in a process group of its own, its
 * output in `log`: the exit code (null = killed at `timeoutMs`, or never
 * started) and the last of the output. Over when the script itself ends:
 * what it leaves running goes on, and can write as long as it likes, since a
 * `cat` of its own, not this process, takes the output to the log. (The log
 * itself as stdout would be emptied by a script's `> /dev/stderr`.)
 */
export async function runLogged(
	o: Boxed & {
		/** Names it in the timeout line. */
		what: string;
		cwd: string;
		log: string;
		timeoutMs: number;
		drainMs?: number;
	},
): Promise<{ code: number | null; out: string }> {
	const { what, cwd, bin, args, env, log, timeoutMs, drainMs = DRAIN_MS } = o;
	// A new file: what an earlier run left behind may still write to its own.
	await rm(log, { force: true });
	const fh = await open(log, "a+", 0o600);
	try {
		let note = "";
		// In its own group: the timeout's kill must not cut the output short.
		const sink = spawn("cat", [], {
			stdio: ["pipe", fh.fd, fh.fd],
			detached: true,
		});
		sink.unref();
		const { stdin } = sink;
		if (!stdin) throw new Error(`no pipe to the log ${log}`);
		const drained = once(sink, "close").catch(() => {});
		const code = await new Promise<number | null>((resolve) => {
			const child = spawn(bin, args, {
				cwd,
				env,
				stdio: ["ignore", stdin, stdin],
				detached: true,
			});
			// The script has its copies; with this one open `cat` would never end.
			stdin.destroy();
			const timer = setTimeout(() => {
				note = `\n(${what} timed out after ${timeoutMs / 60_000} min)`;
				try {
					if (child.pid) process.kill(-child.pid, "SIGKILL");
				} catch {}
			}, timeoutMs);
			const end = (c: number | null) => {
				clearTimeout(timer);
				resolve(c);
			};
			child.once("error", (e) => {
				note += `\n${e.message}`;
				end(null);
			});
			child.once("exit", end);
		});
		// At once, unless something left running still holds the output.
		const waited = new AbortController();
		await Promise.race([
			drained,
			sleep(drainMs, undefined, { signal: waited.signal }),
		]);
		waited.abort();
		const { size } = await fh.stat();
		const { buffer, bytesRead } = await fh.read({
			buffer: Buffer.alloc(OUT_BYTES),
			position: Math.max(0, size - OUT_BYTES),
		});
		const out = buffer.toString("utf8", 0, bytesRead) + note;
		return { code, out: out.trim() };
	} finally {
		await fh.close();
	}
}
