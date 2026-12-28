/**
 * FOX-218: the owner answers an art ticket's candidates on the page: this one
 * is final, change this one, none of them, or a free answer; and what the
 * session is told. Names and helpers: fixtures/art-answer.ts.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { toldTo } from "./fixtures/art.ts";
import {
	ANSWER,
	answerBlock,
	answerBox,
	answerCount,
	answerPage,
	answerPick,
	answerPress,
	answerReceived,
	answerRefused,
	answerReviewDoc,
	answerSays,
	answerSent,
	answerShown,
	answerTicket,
	answerWrite,
	CANDIDATES,
	COMPARE,
	GREY,
} from "./fixtures/art-answer.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import { toldAll } from "./fixtures/draw.ts";
import { finishSetup, finishTeardown } from "./fixtures/finish-world.ts";
import { button, ticketDetail } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-art-answer-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

/** An art ticket stopped on four candidates, open on the page. */
async function candidates() {
	const t = await answerTicket();
	await answerBlock(t, { images: CANDIDATES });
	admin = await answerPage(t);
	return { t, page: admin.page };
}

describe("answering an art ticket's candidates (FOX-218)", () => {
	test("number 2 picked and used: the ticket goes on and its session is told number 2 of this round is final; with nothing picked it is not sent [FOX-218 AC1]", async () => {
		const { t, page } = await candidates();
		await answerRefused(t, page, ANSWER.final, "nothing picked");
		await answerPick(page, 2);
		await answerPress(page, ANSWER.final);
		answerSays(await answerSent(t), "", /\b2\b/, /\bfinal\b/i);
	});

	test("number 3 picked with what to change: the session is told to go on from number 3, and the change as written; without a pick or without text it is not sent [FOX-218 AC2]", async () => {
		const { t, page } = await candidates();
		const text = "把燈罩拉高\n底座細一點";
		await answerWrite(page, text);
		await answerRefused(t, page, ANSWER.change, "nothing picked");
		await answerPick(page, 3);
		await answerWrite(page, "");
		await answerRefused(t, page, ANSWER.change, "no text");
		await answerWrite(page, "  \n ");
		await answerRefused(t, page, ANSWER.change, "blank text");
		await answerWrite(page, text);
		await answerPress(page, ANSWER.change);
		answerSays(
			await answerSent(t),
			text,
			/\b3\b/,
			/\b(change|based? on|start from)\b/i,
		);
	});

	test("none of them, with the reason: the session is told the whole round is turned down, and why; without a reason it is not sent [FOX-218 AC3]", async () => {
		const { t, page } = await candidates();
		await answerRefused(t, page, ANSWER.redraw, "no reason");
		await answerWrite(page, "  \n ");
		await answerRefused(t, page, ANSWER.redraw, "a blank reason");
		const text = "這是油燈，不是檯燈\n沒有電線";
		await answerWrite(page, text);
		await answerPress(page, ANSWER.redraw);
		const own = answerSays(
			await answerSent(t),
			text,
			/\b(none|all|every|whole)\b/i,
			/\b(reject|redraw|draw|turn(s|ed)? down|sen[dt] back)/i,
		);
		assert.doesNotMatch(own, /\b[1-4]\b/, "names no candidate");
	});

	test("a free answer in the text box: the ticket goes on and the session gets it as written, line breaks included [FOX-218 AC7]", async () => {
		const { t, page } = await candidates();
		const text =
			"圖示用 2 號\n\n背景 5 號改亮一點：\n  - 天空 <淺藍> & 雲\n  - 地面不變";
		await answerWrite(page, text);
		await answerPress(page, ANSWER.free);
		const r = await answerSent(t);
		assert.ok(r.text.includes(text), r.answer);
	});

	test("a free answer with a picture picked, sent with Ctrl+Enter: the session is told the number too, not as final", async () => {
		const { t, page } = await candidates();
		await answerPick(page, 3);
		await answerWrite(page, "短一點");
		await answerBox(page).press("Control+Enter");
		const own = answerSays(await answerSent(t), "短一點", /\bimage 3\b/);
		assert.doesNotMatch(own, /final/i);
	});

	for (const [what, kind, images] of [
		["an art ticket's blocker without pictures", "art", []],
		["a feature ticket's blocker with pictures", "feature", CANDIDATES],
	] as const)
		test(`${what} keeps the one text field and Unblock, with none of the three actions [FOX-218 AC5]`, async () => {
			const t = await answerTicket({ kind });
			await answerBlock(t, { images: [...images] });
			admin = await answerPage(t);
			const { page } = admin;
			const detail = ticketDetail(page);
			const field = detail.locator("input[name=answer]");
			await field.waitFor({ timeout: 5000 });
			for (const name of [
				ANSWER.final,
				ANSWER.change,
				ANSWER.redraw,
				ANSWER.free,
			])
				assert.equal(await button(detail, name).count(), 0, name);
			assert.equal(await detail.getByRole("radio").count(), 0);
			assert.equal(await answerBox(page).count(), 0);
			await field.fill("use the old lamp");
			await button(detail, "Unblock").click();
			assert.equal((await answerSent(t)).answer, "use the old lamp");
		});
});

describe("comparison pictures (FOX-218)", () => {
	test("four candidates and one comparison: all five show, the comparison is labelled so and cannot be picked [FOX-218 AC8]", async () => {
		const t = await answerTicket();
		await answerBlock(t, { images: CANDIDATES, compare: [GREY] });
		admin = await answerPage(t);
		const { page } = admin;
		const blocker = ticketDetail(page).locator("div.blocker");
		const imgs = blocker.getByRole("img");
		await waitFor(
			async () => (await imgs.count()) === 5,
			"five pictures by the blocker",
			5000,
		);
		const shown = await answerShown(imgs);
		for (const c of [...CANDIDATES, GREY])
			assert.equal(await answerCount(page, shown, c), 1, `one of ${c}`);
		const marked = blocker.getByRole("img", { name: ANSWER.comparison });
		assert.equal(await marked.count(), 1, "one is a comparison");
		assert.equal(
			await answerCount(page, await answerShown(marked), GREY),
			1,
			"the right one",
		);
		assert.ok(
			await blocker.getByText(ANSWER.comparison).first().isVisible(),
			"a label the owner sees",
		);
		const radios = ticketDetail(page).getByRole("radio", { disabled: false });
		assert.equal(await radios.count(), CANDIDATES.length);
		for (const n of CANDIDATES.keys()) await answerPick(page, n + 1);
	});

	test("the review document says how to mark a picture as comparison only [FOX-218 AC8]", async () => {
		toldTo(
			await answerReviewDoc(await answerTicket()),
			"mark a comparison",
			new RegExp(`${COMPARE}\\b`),
			/\bcompar/i,
		);
	});
});

describe("the art review document (FOX-218)", () => {
	test("all candidates turned down: check the understanding and the reference images again, write down what was wrong, then draw; not only another style; ask when the reason is unclear [FOX-218 AC6]", async () => {
		const t = await answerTicket();
		await answerReceived(t.a.w, "nova", t.sid, 1);
		const none =
			/\b(none of|all of them|every candidate|whole round|reject(s|ed)?|turn(s|ed)? down|redraw)\b/i;
		toldAll(await answerReviewDoc(t), {
			"check the need and the references again first": [
				none,
				/\breference/i,
				/\b(again|re-?check|re-?read)\b/i,
				/\bbefore\b|\bfirst\b|\bthen\b/i,
			],
			"write down what the last round got wrong": [
				/\bwrite down\b/i,
				/\b(wrong|misread|misunderstood)\b/i,
				/\bround\b/i,
			],
			"never only another style": [
				none,
				/\bstyle\b/i,
				/\b(not|never|don't)\b/i,
			],
			"ask when the reason is unclear": [none, /\bask\b/i, /\breason\b/i],
		});
	});
});
