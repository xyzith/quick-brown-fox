/**
 * A ticket session that Claude's safeguards refused for good (a stdout line
 * `system` / `model_refusal_no_fallback`; the CLI then refuses every later
 * message of that session): the runner blocks the running ticket, and once
 * the owner approves it again the start makes a new session from the old
 * one's branch instead of sending the brief to the flagged session. Each
 * test its own hub with a NOVA runner (`fixtures/finish-world.ts`), ticket
 * sessions run by the fake claude, whose EMIT lines write the refusal.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import type { DeviceClient } from "../src/devtools/device.ts";
import {
	finishDevice as deviceOf,
	finishSetup,
	finishTeardown,
	finishWorld as freshWorld,
	finishTicket as must,
	finishReady as readyTicket,
	finishRunner as upRunner,
	type FinishWorld as World,
} from "./fixtures/finish-world.ts";
import {
	answerReady,
	runningOn,
	sessionIdle,
	sessionOut,
	worktreeOf,
} from "./fixtures/reassign.ts";
import { git, sleep, waitFor } from "./fixtures/util.ts";

before(() => finishSetup("fox-e2e-safeguard-refusal-"));
afterEach(finishTeardown);

/** The line the CLI writes when no model is left to retry a refused turn on. */
const REFUSAL = {
	type: "system",
	subtype: "model_refusal_no_fallback",
	original_model: "claude-test",
	api_refusal_category: "reasoning_extraction",
};
const emit = (o: object) =>
	`EMIT ${Buffer.from(JSON.stringify(o)).toString("base64")}`;

/** A running ticket on NOVA whose session finished its first turn. */
async function runningTicket(w: World, title: string) {
	const id = await readyTicket(w, title);
	const sid = await runningOn(w, id, "nova");
	await sessionIdle(w, "nova", sid);
	return { id, sid, wt: worktreeOf(w, "nova", sid) };
}

/** The owner's message to session `sid`, as the chat sends it. */
async function send(d: DeviceClient, sid: string, text: string) {
	const r = await d.command(
		"session.send",
		{ sessionId: sid, text },
		undefined,
		"nova",
	);
	assert.equal(r.ok, true, r.error ?? "");
}

/** Ticket `id` blocked; its blocker. */
const blockedOn = (w: World, id: number) =>
	waitFor(
		() => must(w, id).status === "blocked" && must(w, id).blocker,
		`FOX-${id} blocked`,
	);

/** The session's turn of `sid` writes a refusal line, then ends. */
async function refuse(w: World, d: DeviceClient, sid: string) {
	await send(d, sid, `${emit(REFUSAL)}\nhello`);
	await sessionIdle(w, "nova", sid);
}

describe("a ticket session refused by Claude's safeguards", () => {
	test("the runner blocks its running ticket with a Claude safeguards blocker", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const { id, sid } = await runningTicket(w, "被 safeguard 擋下");
		await refuse(w, d, sid);
		const b = await blockedOn(w, id);
		assert.equal(b.where, "Claude safeguards");
		assert.match(b.need, /cannot go on/);
	});

	test("the refusal's name inside a tool result is not a refusal: the ticket stays running", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const { id, sid } = await runningTicket(w, "log 裡有那個字");
		await send(d, sid, `TOOL grep model_refusal_no_fallback out.jsonl`);
		await sessionIdle(w, "nova", sid);
		// The blocker would follow the turn's line at once; give it time.
		await sleep(1500);
		assert.equal(must(w, id).status, "running");
	});

	test("approved again, the start makes a new session from the refused one's last commit and leaves the old worktree alone; a later refusal of the old session does not block it", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const { id, sid, wt } = await runningTicket(w, "擋下後重開");
		await writeFile(join(wt, "half.txt"), "half done\n");
		git(wt, "add", ".");
		git(wt, "commit", "-qm", "half the work");
		const head = git(wt, "rev-parse", "HEAD");
		await refuse(w, d, sid);
		await blockedOn(w, id);
		const before = await sessionOut(w, "nova", sid);
		await answerReady(w, d.key, id);
		const next = await waitFor(() => {
			const t = must(w, id);
			const last = t.sessions.at(-1);
			return t.status === "running" && last !== sid && last;
		}, `FOX-${id} running in a new session`);
		await sessionIdle(w, "nova", next);
		const nwt = worktreeOf(w, "nova", next);
		assert.equal(
			git(nwt, "rev-parse", "HEAD"),
			head,
			"the new branch starts at the old one's head",
		);
		assert.ok(existsSync(join(nwt, "half.txt")), "the old commit came along");
		assert.ok(existsSync(wt), "the old worktree is left as it is");
		assert.equal(
			await sessionOut(w, "nova", sid),
			before,
			"nothing was sent to the refused session",
		);
		assert.match(
			await sessionOut(w, "nova", next),
			/stopped by Claude's safeguards/,
			"the brief says why it is a new session",
		);
		// The owner writes to the old session again: refused again, but the
		// ticket is the new session's now and stays running.
		await refuse(w, d, sid);
		await sleep(1500);
		assert.equal(must(w, id).status, "running");
	});

	test("approved again with uncommitted changes in the refused session's worktree: the start is refused and no session is made", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const { id, sid, wt } = await runningTicket(w, "擋下時還有沒 commit 的");
		await writeFile(join(wt, "wip.txt"), "uncommitted\n");
		await refuse(w, d, sid);
		await blockedOn(w, id);
		const sessions = must(w, id).sessions.length;
		await answerReady(w, d.key, id);
		const b = await waitFor(() => {
			const t = must(w, id);
			return (
				t.status === "blocked" &&
				/uncommitted changes/.test(t.blocker?.need ?? "") &&
				t.blocker
			);
		}, `FOX-${id} refused for the dirty worktree`);
		assert.match(b.need, /commit or discard them/);
		assert.equal(must(w, id).sessions.length, sessions, "no new session");
		assert.ok(existsSync(join(wt, "wip.txt")), "the change is still there");
	});
});
