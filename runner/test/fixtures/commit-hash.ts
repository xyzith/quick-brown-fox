/**
 * FOX-325: a ticket's commit on the base carries no ticket mark; the ticket
 * keeps its hash. A session's hand-in with its commit description, Accept,
 * and what is on the canonical copy afterwards, on the worlds of
 * finish-world.ts.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { sessionGone } from "./cancel-cleanup.ts";
import {
	type FinishWorld,
	finishDone,
	finishReady,
	finishTicket,
} from "./finish-world.ts";
import {
	hasBranch,
	runningOn,
	sessionIdle,
	sessionInitLine,
	worktreeOf,
} from "./reassign.ts";
import { git, runnerCli, waitFor } from "./util.ts";

/** A running ticket's session on NOVA whose turn is over. */
export interface CommitSession {
	w: FinishWorld;
	id: number;
	sid: string;
	env: Record<string, string>;
	/** Its worktree and its branch (in NOVA's clone). */
	wt: string;
	branch: string;
}

/** A ticket NOVA started, with one commit writing `file` in its worktree. */
export async function commitSession(w: FinishWorld): Promise<CommitSession> {
	const id = await finishReady(w, "a brass lamp");
	const sid = await runningOn(w, id, "nova");
	const env = (await sessionInitLine(w, "nova", sid)).foxEnv;
	await sessionIdle(w, "nova", sid);
	const wt = worktreeOf(w, "nova", sid);
	const s = { w, id, sid, env, wt, branch: "" };
	s.branch = git(wt, "branch", "--show-current");
	await commitFile(s, "lamp.txt", "The lamp gives light");
	return s;
}

/** One more commit in the session's worktree; its hash. */
export async function commitFile(
	s: CommitSession,
	file: string,
	message: string,
) {
	await writeFile(join(s.wt, file), `${file}\n`);
	git(s.wt, "add", ".");
	git(s.wt, "commit", "-qm", message);
	return git(s.wt, "rev-parse", "HEAD");
}

/** The session hands its commits in with this description; the handed-in head. */
export async function commitHandIn(s: CommitSession, subject: string) {
	const r = await runnerCli(s.env, [
		"ticket",
		"status",
		"review",
		"--subject",
		subject,
	]);
	assert.equal(r.code, 0, `ticket status review --subject: ${r.stderr}`);
	const t = finishTicket(s.w, s.id);
	assert.equal(t.status, "review");
	assert.equal(t.delivery?.head, git(s.wt, "rev-parse", "HEAD"));
	return t.delivery?.head as string;
}

/** The owner accepts the ticket and it is done; its recorded commit. */
export async function commitAccept(s: CommitSession, d: DeviceClient) {
	await d.accept(finishTicket(s.w, s.id));
	await finishDone(s.w, s.id);
	return finishTicket(s.w, s.id).commit;
}

/** Title and whole message of the canonical copy's top commit. */
export const commitOnUp = (w: FinishWorld) => {
	const message = git(w.up, "log", "-1", "--format=%B", "main");
	return { title: message.split("\n")[0], message };
};

/** The hashes on the canonical copy's main that touch `file`, newest first. */
export const commitsOf = (w: FinishWorld, file: string) =>
	git(w.up, "log", "--first-parent", "--format=%H", "main", "--", file)
		.split("\n")
		.filter(Boolean);

/**
 * The hand-in squashed onto main with `message` in NOVA's clone and pushed,
 * by hand instead of by an Accept; its hash.
 */
export function commitSquashByHand(
	{ w }: CommitSession,
	head: string,
	message: string,
) {
	const clone = w.clones.nova;
	git(clone, "merge", "-q", "--squash", head);
	git(clone, "commit", "-qm", message);
	git(clone, "push", "-q", "fox-sync", "main");
	return git(clone, "rev-parse", "HEAD");
}

/** The worktree and the branch are both still there. */
export function commitKept(s: CommitSession, when: string) {
	assert.ok(existsSync(s.wt), `the worktree is kept ${when}`);
	assert.ok(hasBranch(s.w.clones.nova, s.branch), `branch kept ${when}`);
}

/** The worktree and the branch are both deleted. */
export const commitGone = (s: CommitSession) =>
	waitFor(
		() => sessionGone(s.w, "nova", s.sid),
		`the worktree and branch of ${s.sid} are deleted`,
		10_000,
	);
