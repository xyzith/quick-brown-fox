/**
 * FOX-291: an art ticket's session, answered on the page, gets only what is
 * new to it: the answer and this round's picture, not the spec, its own
 * record or an earlier round's picture. Helpers: fixtures/come-back.ts.
 */
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import { ticketRef } from "@fox/shared";
import type { Page } from "playwright";
import { artWorld } from "./fixtures/art.ts";
import {
	ANSWER,
	type AnswerTicket,
	answerBlock,
	answerBox,
	answerCount,
	answerPage,
	answerPress,
	answerReceived,
	answerSent,
	answerWrite,
	CANDIDATES,
	CYAN,
	MAGENTA,
	ownerFile,
	ROUND,
} from "./fixtures/art-answer.ts";
import {
	type AdminPage,
	closeBrowser,
	pasteImage,
} from "./fixtures/browser.ts";
import {
	BACK_CRITERIA,
	BACK_FOLLOWUP,
	BACK_PROGRESS,
	BACK_STORY,
	BACK_TITLE,
	type BackTicket,
	backRecord,
	backTicket,
	hasNone,
	hasSpec,
} from "./fixtures/come-back.ts";
import {
	finishSetup,
	finishTeardown,
	finishTicket,
} from "./fixtures/finish-world.ts";
import { noisyPng } from "./fixtures/png.mjs";
import { sessionIdle } from "./fixtures/reassign.ts";
import { openTicket } from "./fixtures/tickets-ui.ts";

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-come-back-art-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

/** An art ticket with the marker spec and record, stopped on candidates and open on the page. */
async function candidates() {
	const a = await artWorld();
	const back = await backTicket(a.w, a.d.key, { kind: "art" });
	const t: AnswerTicket = { a, id: back.id, sid: back.sid, env: back.env };
	await backRecord(back);
	await answerBlock(t, { images: CANDIDATES });
	admin = await answerPage(t);
	return { t, back, page: admin.page };
}

/** The name in $FOX_ART_DIR/reference of the picture of colour `want`. */
async function referenceOf(
	page: Page,
	t: BackTicket,
	want: typeof CYAN,
): Promise<string> {
	const dir = join(t.env.FOX_ART_DIR, "reference");
	for (const f of await readdir(dir)) {
		const image = {
			mediaType: `image/${f.split(".").at(-1)}`,
			data: (await readFile(join(dir, f))).toString("base64"),
		};
		if ((await answerCount(page, [image], want)) === 1) return f;
	}
	return assert.fail(`no picture of ${want} in ${dir}`);
}

test("an answered art ticket: its session gets the ticket's number, the blocker's name and the answer as written, not the story, the criteria, the blocker's text, its followups or its own progress [FOX-291 AC1]", async () => {
	const { t, back, page } = await candidates();
	const first = await answerReceived(back.w, "nova", t.sid, 1);
	hasSpec(first.text, BACK_STORY, BACK_CRITERIA);
	const need = finishTicket(back.w, t.id).blocker?.need;
	assert.ok(need);
	const answer = "燈罩再高一點\n底座要胡桃木色";
	await answerWrite(page, answer);
	await answerPress(page, ANSWER.redraw);
	const { text } = await answerSent(t);
	for (const part of [ticketRef(t.id), BACK_TITLE, ROUND, answer])
		assert.ok(text.includes(part), `has "${part}": ${text}`);
	hasNone(text, [
		BACK_STORY,
		...BACK_CRITERIA,
		need,
		BACK_FOLLOWUP,
		BACK_PROGRESS,
	]);
});

test("a second answer with another picture: the message holds that picture and its file's path, and no longer names the earlier answer's [FOX-291 AC2]", async () => {
	const { t, back, page } = await candidates();
	await answerWrite(page, "要像這張");
	await pasteImage(answerBox(page), ownerFile());
	await answerPress(page, ANSWER.redraw);
	const one = await answerSent(t);
	assert.equal(await answerCount(page, one.images, MAGENTA), 1);
	const earlier = `reference/${await referenceOf(page, back, MAGENTA)}`;
	assert.ok(one.text.includes(earlier), `${earlier} in: ${one.text}`);

	await sessionIdle(back.w, "nova", t.sid);
	await answerBlock(t, { where: "Round 8: a brass lamp", images: CANDIDATES });
	await page.reload();
	await openTicket(page, t.id);
	await answerWrite(page, "換成這張的顏色");
	await pasteImage(answerBox(page), {
		...ownerFile(),
		buffer: noisyPng(96, 96, 8, 1, CYAN),
	});
	await answerPress(page, ANSWER.redraw);
	const two = await answerReceived(back.w, "nova", t.sid, 3);
	assert.ok(two.text.includes("換成這張的顏色"), two.text);
	assert.equal(two.images.length, 1, "one picture attached");
	assert.equal(await answerCount(page, two.images, CYAN), 1, "this answer's");
	const current = `reference/${await referenceOf(page, back, CYAN)}`;
	assert.notEqual(current, earlier);
	assert.ok(two.text.includes(current), `${current} in: ${two.text}`);
	hasNone(two.text, [earlier]);
});
