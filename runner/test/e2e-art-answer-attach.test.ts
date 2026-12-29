/**
 * FOX-292: a picture attached to the answer to an art ticket's candidates
 * leaves the send buttons' height alone (the owner saw them stretch to the
 * thumbnail's height). Helpers: fixtures/art-answer.ts.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import {
	ANSWER,
	answerBlock,
	answerBox,
	answerPage,
	answerTicket,
	CANDIDATES,
	ownerFile,
} from "./fixtures/art-answer.ts";
import {
	type AdminPage,
	closeBrowser,
	pasteImage,
} from "./fixtures/browser.ts";
import { finishSetup, finishTeardown } from "./fixtures/finish-world.ts";
import { button, ticketDetail } from "./fixtures/tickets-ui.ts";

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-art-answer-attach-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

test("a picture attached to the answer: the send buttons keep their height [FOX-292 AC8]", async () => {
	const t = await answerTicket();
	await answerBlock(t, { images: CANDIDATES });
	admin = await answerPage(t);
	const { page } = admin;
	const detail = ticketDetail(page);
	/** The heights of the send buttons, in px. */
	const heights = () =>
		Promise.all(
			[ANSWER.free, ANSWER.final, ANSWER.change, ANSWER.redraw].map(
				async (n) => {
					const box = await button(detail, n).boundingBox();
					assert.ok(box, `"${n}" shows`);
					return Math.round(box.height);
				},
			),
		);
	const box = answerBox(page);
	await box.waitFor({ timeout: 5000 });
	const before = await heights();
	await pasteImage(box, ownerFile());
	const img = detail.locator("fox-attach img").first();
	await img.waitFor({ timeout: 5000 });
	await img.evaluate((i: HTMLImageElement) => i.decode());
	assert.deepEqual(await heights(), before);
});
