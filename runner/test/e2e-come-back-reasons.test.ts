/**
 * FOX-291: a ticket that comes back for another reason than an answered
 * blocker (sent back after a failed Accept, a decision overruled, a merge
 * conflict) brings only that, and a new session on another runner still gets
 * everything. Helpers: fixtures/come-back.ts.
 */
import assert from "node:assert/strict";
import { afterEach, before, test } from "node:test";
import { signAuthorization } from "@fox/shared";
import {
	AcceptCtl,
	acceptFailures,
	CHECK_SAYS,
	CTL_DEPLOY,
} from "./fixtures/accept-ctl.ts";
import { answerReceived } from "./fixtures/art-answer.ts";
import {
	BACK_CRITERIA,
	BACK_FOLLOWUP,
	BACK_PROGRESS,
	BACK_STORY,
	type BackTicket,
	backBlock,
	backCli,
	backHandIn,
	backRecord,
	backTicket,
	hasNone,
	hasNoSpec,
	hasSpec,
} from "./fixtures/come-back.ts";
import {
	finishDevice,
	finishMoveMain,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import {
	answerReady,
	reassignTo,
	runningOn,
	stopRunner,
} from "./fixtures/reassign.ts";
import { waitFor } from "./fixtures/util.ts";

let ctl: AcceptCtl | undefined;

before(() => finishSetup("fox-e2e-come-back-reasons-"));
afterEach(async () => {
	await ctl?.end();
	ctl = undefined;
	await finishTeardown();
});

async function novaWorld(o: Parameters<typeof finishWorld>[0] = {}) {
	const w = await finishWorld(o);
	await finishRunner(w, "nova");
	return { w, d: await finishDevice(w) };
}

/** What its same session is told on the first come-back. */
async function backMessage(t: BackTicket) {
	const { text } = await answerReceived(t.w, "nova", t.sid, 2);
	assert.equal(await runningOn(t.w, t.id, "nova"), t.sid, "the same session");
	return text;
}

test("Accept failed and the owner sends it back with a note: the message has the note, the reason the runner recorded and the steps before the next hand-in, not the spec [FOX-291 AC6]", async () => {
	ctl = await AcceptCtl.make();
	const { w, d } = await novaWorld({
		seed: ctl.seed({ check: true }),
		deploy: CTL_DEPLOY,
	});
	const t = await backTicket(w, d.key);
	await backRecord(t);
	await backHandIn(t, "left.txt", "left\n");
	await finishMoveMain(w, "right.txt", "right\n");
	await d.accept(finishTicket(w, t.id));
	await waitFor(() => acceptFailures(w, t.id)[0], "the Accept failed");
	await answerReady(w, d.key, t.id, "ANSWER-MARK make both fit");
	const text = await backMessage(t);
	for (const part of ["ANSWER-MARK make both fit", ...CHECK_SAYS])
		assert.ok(text.includes(part), `has "${part}": ${text}`);
	assert.match(text, /before handing in again/i);
	assert.match(text, /review loop/i);
	hasNoSpec(text);
	hasNone(text, [BACK_PROGRESS, BACK_FOLLOWUP]);
});

test("a decision overruled with a note: the message has its number, what it was and the note, not the spec [FOX-291 AC7]", async () => {
	const { w, d } = await novaWorld();
	const t = await backTicket(w, d.key);
	const what = "DECISION-MARK dusk means 18:00";
	const note = "OVERRULE-MARK dusk means sunset";
	await backCli(t, "decision", "--what", what, "--why", "the spec is silent");
	await backHandIn(t, "lamp.txt", "lamp\n");
	w.tickets.reviewDecision(
		t.id,
		"D1",
		"overruled",
		note,
		await signAuthorization(d.key, finishTicket(w, t.id), {
			notes: { D1: note },
		}),
	);
	const text = await backMessage(t);
	assert.match(text, /\bD1\b/);
	for (const part of [what, note])
		assert.ok(text.includes(part), `has "${part}": ${text}`);
	hasNoSpec(text);
});

test("Accept hits a merge conflict and the runner sends it back: the message has the conflict fix's steps, not the spec [FOX-291 AC8]", async () => {
	const { w, d } = await novaWorld();
	const t = await backTicket(w, d.key);
	await backHandIn(t, "f.txt", "ticket side\n");
	await finishMoveMain(w, "f.txt", "main side\n");
	await d.accept(finishTicket(w, t.id));
	const text = await backMessage(t);
	assert.match(text, /conflict fix only/i);
	assert.match(text, /git merge main/);
	assert.match(text, /ticket status review/);
	hasNoSpec(text);
});

test("reassigned to another runner: the new session's first message has the whole spec and the ticket's record [FOX-291 AC9]", async () => {
	const { w, d } = await novaWorld();
	const t = await backTicket(w, d.key);
	await backRecord(t);
	await backBlock(t, "The hum", "NEED-MARK which note?");
	await stopRunner(w, "nova");
	await answerReady(w, d.key, t.id, "ANSWER-MARK use oil");
	await finishRunner(w, "rho");
	const r = await reassignTo(w, d.key, t.id, "rho");
	assert.equal(r.status, 200, r.error ?? "");
	const sid = await runningOn(w, t.id, "rho");
	assert.notEqual(sid, t.sid);
	const { text } = await answerReceived(w, "rho", sid, 1);
	hasSpec(text, BACK_STORY, BACK_CRITERIA);
	for (const part of [
		"NEED-MARK which note?",
		BACK_PROGRESS,
		BACK_FOLLOWUP,
		"ANSWER-MARK use oil",
	])
		assert.ok(text.includes(part), `has "${part}": ${text}`);
});
