/**
 * FOX-291: when a ticket that comes back to its session brings the spec
 * along: not while the session still knows it, in full once it was changed
 * or the conversation was compacted. Helpers: fixtures/come-back.ts.
 */
import assert from "node:assert/strict";
import { afterEach, before, test } from "node:test";
import { answerReceived } from "./fixtures/art-answer.ts";
import {
	BACK_CRITERIA,
	BACK_STORY,
	BACK_TITLE,
	type BackTicket,
	backBlock,
	backTicket,
	hasNone,
	hasNoSpec,
	hasSpec,
} from "./fixtures/come-back.ts";
import {
	finishDevice,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import {
	answerReady,
	autoStart,
	runningOn,
	sessionIdle,
	sessionOut,
} from "./fixtures/reassign.ts";
import { emitText, jsonLines } from "./fixtures/turns.ts";

before(() => finishSetup("fox-e2e-come-back-spec-"));
afterEach(finishTeardown);

async function novaWorld() {
	const w = await finishWorld();
	await finishRunner(w, "nova");
	return { w, d: await finishDevice(w) };
}

/** Message `n` of the ticket's one session, whose turn is then over. */
async function message(t: BackTicket, n: number) {
	const { text } = await answerReceived(t.w, "nova", t.sid, n);
	assert.equal(await runningOn(t.w, t.id, "nova"), t.sid, "the same session");
	await sessionIdle(t.w, "nova", t.sid);
	return text;
}

/** The session stops, the owner answers `answer`: message `n`. */
async function answered(t: BackTicket, n: number, answer: string) {
	await backBlock(t, `Question ${n}`, `NEED-MARK ${n}`);
	await answerReady(t.w, t.key, t.id, answer);
	const text = await message(t, n);
	assert.ok(text.includes(answer), text);
	return text;
}

test("spec unchanged, nothing compacted: the message says that the spec has not changed and which ticket show command reads it again [FOX-291 AC3]", async () => {
	const { w, d } = await novaWorld();
	const t = await backTicket(w, d.key);
	const text = await answered(t, 2, "ANSWER-MARK use oil");
	const says =
		/\bspec\b.*\b(unchanged|(not|n't|never) (been )?changed?|no changes?|(is|are) the same)\b/i;
	assert.ok(
		text.split("\n").some((l) => says.test(l) && /\bticket show\b/.test(l)),
		`a line says the spec has not changed, and names ticket show: ${text}`,
	);
});

test("back to draft, story and a criterion changed, approved again: the same session gets the new story and every criterion [FOX-291 AC4]", async () => {
	const { w, d } = await novaWorld();
	const t = await backTicket(w, d.key);
	await backBlock(t, "The hum", "Which note?");
	// Held while the owner takes it back to draft.
	await autoStart(w, d, "nova", false);
	await answerReady(w, d.key, t.id, "ANSWER-MARK wait");
	w.tickets.setStatusByUser(t.id, "draft");
	const story = "STORY-NEW: as the owner, I want it to purr at dusk.";
	const criteria = [
		BACK_CRITERIA[0],
		"CRIT-NEW: Given noon, Then the lamp is off",
	];
	w.tickets.edit(
		t.id,
		{ title: BACK_TITLE, repo: "fox", story, acceptance: criteria },
		"user",
	);
	await answerReady(w, d.key, t.id);
	await autoStart(w, d, "nova", true);
	const text = await message(t, 2);
	assert.equal(finishTicket(w, t.id).story, story);
	hasSpec(text, story, criteria);
	hasNone(text, [BACK_STORY, BACK_CRITERIA[1]]);
});

test("the conversation was compacted by itself after the spec: the next message has the whole spec, and the one after that, with no further compaction, has not [FOX-291 AC5]", async () => {
	const { w, d } = await novaWorld();
	// Claude compacts in the turn of the first message, after it.
	const t = await backTicket(w, d.key, {
		prompt: emitText([
			{
				type: "system",
				subtype: "compact_boundary",
				compact_metadata: { trigger: "auto", pre_tokens: 180_000 },
			},
		]),
	});
	const compactions = async () =>
		(
			jsonLines(await sessionOut(w, "nova", t.sid)) as { subtype?: string }[]
		).filter((l) => l.subtype === "compact_boundary").length;
	const before = await compactions();
	assert.ok(before > 0, "compacted");
	const two = await answered(t, 2, "ANSWER-MARK use oil");
	hasSpec(two, BACK_STORY, BACK_CRITERIA);
	const three = await answered(t, 3, "ANSWER-MARK use wax");
	assert.equal(await compactions(), before, "no further compaction");
	hasNoSpec(three);
});
