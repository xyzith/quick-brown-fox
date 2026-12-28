/**
 * FOX-102 end to end: cancelling a ticket makes the runner it ran on clean
 * up after it (every session of the ticket stopped, worktrees and local
 * branches force-removed, the handed-in branch deleted from fox-sync, the
 * sessions archived) and log the result on the ticket as one runner event.
 * Each test its own hub with a NOVA runner (`fixtures/finish-world.ts`:
 * own home, a clone of a bare fox-sync), ticket sessions run by the fake
 * claude. The page's parts are in e2e-cancel-cleanup-ui.test.ts.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import {
	busyOn,
	cancelByOwner,
	claudePid,
	cleanupEvents,
	cleanupLogged,
	leadWorker,
	listedOn,
	moveTicket,
	onFoxSync,
	processAlive,
	sessionGone,
} from "./fixtures/cancel-cleanup.ts";
import {
	finishDevice as deviceOf,
	finishSetup,
	finishTeardown,
	finishWorld as freshWorld,
	finishTicket as must,
	finishReady as readyTicket,
	finishUpMain as upMain,
	finishRunner as upRunner,
	type FinishWorld as World,
} from "./fixtures/finish-world.ts";
import {
	blockOn,
	handInFrom,
	hasBranch,
	runningOn,
	sessionIdle,
	sessionInitLine,
	sessionOut,
	stopRunner,
	worktreeOf,
} from "./fixtures/reassign.ts";
import { git, tamperTicket, waitFor } from "./fixtures/util.ts";

const id8 = (sid: string) => sid.slice(0, 8);

before(() => finishSetup("fox-e2e-cancel-cleanup-"));
afterEach(finishTeardown);

/** A running ticket on NOVA whose lead session finished its first turn. */
async function runningTicket(w: World, title: string) {
	const id = await readyTicket(w, title);
	const sid = await runningOn(w, id, "nova");
	await sessionIdle(w, "nova", sid);
	return { id, sid, wt: worktreeOf(w, "nova", sid) };
}

/** Ticket `id` in review: its lead committed one file and handed it in. */
async function handedIn(w: World, title: string) {
	const r = await runningTicket(w, title);
	await writeFile(join(r.wt, "work.txt"), "done\n");
	git(r.wt, "add", ".");
	git(r.wt, "commit", "-qm", "the work");
	await handInFrom(w, "nova", r.sid);
	const branch = must(w, r.id).delivery?.branch;
	assert.equal(must(w, r.id).status, "review");
	assert.equal(branch, `fox/${id8(r.sid)}`);
	assert.ok(onFoxSync(w, branch), "the hand-in is on fox-sync");
	return { ...r, branch };
}

/** The cleanup event says done, and only one was written. */
async function cleanupDone(w: World, id: number) {
	const text = await cleanupLogged(w, id);
	assert.match(text, /^Cleanup done/);
	assert.equal(cleanupEvents(w, id).length, 1, "one cleanup event");
}

describe("cancelling a ticket cleans up its sessions, worktrees and branches (FOX-102)", () => {
	test("a running ticket whose lead claude is mid-turn with uncommitted changes: on cancel NOVA stops that claude, removes the worktree and fox/<id8>, and logs Cleanup done [FOX-102 AC1]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const { id, sid, wt } = await runningTicket(w, "取消跑到一半的");
		await writeFile(join(wt, "wip.txt"), "uncommitted\n");
		const sent = await d.command(
			"session.send",
			{ sessionId: sid, text: "SLEEP 60000" },
			undefined,
			"nova",
		);
		assert.equal(sent.ok, true, sent.error ?? "");
		await busyOn(d, "nova", sid);
		const pid = await claudePid(w, "nova", sid);
		assert.ok(processAlive(pid), "claude runs the turn");
		await cancelByOwner(w, id);
		await cleanupDone(w, id);
		assert.equal(must(w, id).status, "cancelled");
		await waitFor(() => !processAlive(pid), "claude stopped", 5_000);
		assert.ok(!existsSync(wt), "the worktree is gone");
		assert.ok(
			!hasBranch(w.clones.nova, `fox/${id8(sid)}`),
			"the local branch is gone",
		);
	});

	test("a running ticket whose lead has a worker with its own worktree: on cancel the lead's and the worker's worktrees and branches are all removed [FOX-102 AC2]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const { id, sid, wt } = await runningTicket(w, "取消有 worker 的");
		const worker = await leadWorker(w, d, "nova", id, sid);
		assert.ok(existsSync(worker.path), "the worker's worktree is there");
		await cancelByOwner(w, id);
		await cleanupDone(w, id);
		assert.ok(!existsSync(wt), "the lead's worktree is gone");
		assert.ok(sessionGone(w, "nova", sid), "the lead's branch is gone");
		assert.ok(!existsSync(worker.path), "the worker's worktree is gone");
		assert.ok(
			sessionGone(w, "nova", worker.sid),
			"the worker's branch is gone",
		);
	});

	test("a review ticket whose branch was handed in to fox-sync: on cancel the branch is deleted from fox-sync and the local worktree and branch are removed [FOX-102 AC3]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const { id, sid, wt, branch } = await handedIn(w, "取消已交付的");
		await cancelByOwner(w, id);
		await cleanupDone(w, id);
		assert.ok(!onFoxSync(w, branch), "the hand-in is gone from fox-sync");
		assert.ok(!existsSync(wt), "the worktree is gone");
		assert.ok(sessionGone(w, "nova", sid), "the local branch is gone");
		assert.equal(git(w.up, "rev-parse", "main"), upMain(w), "main untouched");
	});

	test("a blocked ticket whose session is idle with its worktree there: on cancel the worktree and branch are removed [FOX-102 AC4]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const { id, sid, wt } = await runningTicket(w, "取消卡住的");
		blockOn(w, id, sid);
		assert.equal(must(w, id).status, "blocked");
		await writeFile(join(wt, "wip.txt"), "uncommitted\n");
		await cancelByOwner(w, id);
		await cleanupDone(w, id);
		assert.ok(!existsSync(wt), "the worktree is gone");
		assert.ok(sessionGone(w, "nova", sid), "the local branch is gone");
	});

	test("NOVA offline when the ticket is cancelled: its worktree stays meanwhile; once NOVA connects it does the same cleanup (fox-sync branch too) and the log says so [FOX-102 AC5]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const { id, sid, wt, branch } = await handedIn(w, "離線時取消");
		await stopRunner(w, "nova");
		await cancelByOwner(w, id);
		assert.ok(existsSync(wt), "nothing to clean while NOVA is away");
		assert.equal(cleanupEvents(w, id).length, 0);
		await upRunner(w, "nova");
		await cleanupDone(w, id);
		assert.ok(!existsSync(wt), "the worktree is gone");
		assert.ok(sessionGone(w, "nova", sid), "the local branch is gone");
		assert.ok(!onFoxSync(w, branch), "the hand-in is gone from fox-sync");
	});

	test("a ticket cancelled before this feature (sessions left over, no cleanup then): NOVA cleans it up when it next connects and logs it [FOX-102 AC5]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const { id, sid, wt } = await runningTicket(w, "舊的取消殘留");
		await writeFile(join(wt, "wip.txt"), "uncommitted\n");
		await stopRunner(w, "nova");
		// Cancelled as an older hub left it: the status only.
		tamperTicket(join(w.dir, "hub.db"), id, (t) => {
			t.status = "cancelled";
		});
		assert.ok(existsSync(wt));
		await upRunner(w, "nova");
		await cleanupDone(w, id);
		assert.ok(!existsSync(wt), "the worktree is gone");
		assert.ok(sessionGone(w, "nova", sid), "the local branch is gone");
	});

	test("fox-sync refuses deleting the handed-in branch: the ticket stays cancelled, the log says Cleanup incomplete naming that step and git's reason, and the worktree and local branch are still removed [FOX-102 AC6]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const { id, sid, wt, branch } = await handedIn(w, "刪除被拒");
		const hook = join(w.up, "hooks", "pre-receive");
		await writeFile(
			hook,
			"#!/bin/sh\necho 'deletes are not allowed here' >&2\nexit 1\n",
		);
		await chmod(hook, 0o755);
		await cancelByOwner(w, id);
		const text = await cleanupLogged(w, id);
		assert.equal(must(w, id).status, "cancelled");
		assert.match(text, /^Cleanup incomplete/);
		assert.ok(
			text.includes(`delete ${branch} from fox-sync`),
			`names the step: ${text}`,
		);
		assert.match(text, /pre-receive|deletes are not allowed|rejected/);
		assert.ok(onFoxSync(w, branch), "the branch is still on fox-sync");
		assert.ok(!existsSync(wt), "the worktree is still removed");
		assert.ok(sessionGone(w, "nova", sid), "the local branch is still removed");
		assert.equal(cleanupEvents(w, id).length, 1, "one cleanup event");
	});

	test("a cancelled and cleaned-up ticket moved back to draft and approved again starts a new session in a new worktree from the base, never --resume of the old one [FOX-102 AC7]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const { id, sid, wt } = await runningTicket(w, "取消後重來");
		await writeFile(join(wt, "old.txt"), "old\n");
		git(wt, "add", ".");
		git(wt, "commit", "-qm", "old work");
		await cancelByOwner(w, id);
		await cleanupDone(w, id);
		const oldOut = await sessionOut(w, "nova", sid);
		await moveTicket(w, id, "draft");
		await moveTicket(w, id, "ready", {
			authorization: await d.authorize(must(w, id)),
		});
		const sid2 = await waitFor(() => {
			const t = must(w, id);
			const last = t.sessions.at(-1);
			return t.status === "running" && last !== sid && last;
		}, `FOX-${id} running in a new session`);
		assert.notEqual(sid2, sid, "a new session");
		const init = await sessionInitLine(w, "nova", sid2);
		assert.ok(!init.argv.includes("--resume"), "not a resume");
		assert.ok(!init.argv.includes(sid), "the old session is not named");
		const wt2 = worktreeOf(w, "nova", sid2);
		assert.ok(init.cwd.startsWith(wt2), init.cwd);
		assert.equal(git(wt2, "rev-parse", "HEAD"), upMain(w), "from the base");
		assert.ok(!existsSync(join(wt2, "old.txt")), "none of the old work");
		assert.equal(
			await sessionOut(w, "nova", sid),
			oldOut,
			"nothing new in the old session",
		);
	});

	test("a ticket with a lead and a worker session: after the cleanup session.list reports both archived, and their transcripts are still there [FOX-102 AC9]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const { id, sid } = await runningTicket(w, "取消後封存");
		const worker = await leadWorker(w, d, "nova", id, sid);
		await cancelByOwner(w, id);
		await cleanupLogged(w, id);
		const listed = await listedOn(d, "nova");
		for (const s of [sid, worker.sid]) {
			assert.equal(
				listed.find((x) => x.sessionId === s)?.archived,
				true,
				`${s} archived`,
			);
			const out = join(w.paths.nova.stateDir, "sessions", s, "out.jsonl");
			assert.ok((await stat(out)).size > 0, `${s}'s transcript is kept`);
			assert.match(await readFile(out, "utf8"), /"type":"result"/);
		}
	});
});
