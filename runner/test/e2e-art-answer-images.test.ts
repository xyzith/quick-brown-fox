/**
 * FOX-218: the pictures the owner attaches to an answer to an art ticket's
 * candidates reach the session, stay on the ticket, and reach a session that
 * takes the ticket over. Names and helpers: fixtures/art-answer.ts.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page } from "playwright";
import {
	ANSWER,
	type AnswerTicket,
	answerBlock,
	answerBox,
	answerCount,
	answerOnDisk,
	answerPage,
	answerPick,
	answerPress,
	answerReceived,
	answerSent,
	answerShown,
	answerTakeover,
	answerTicket,
	answerWrite,
	CANDIDATES,
	CYAN,
	MAGENTA,
	ownerFile,
} from "./fixtures/art-answer.ts";
import {
	type AdminPage,
	closeBrowser,
	pasteImage,
} from "./fixtures/browser.ts";
import { finishSetup, finishTeardown } from "./fixtures/finish-world.ts";
import { button, openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-art-answer-images-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

/** An art ticket with a reference image of its own, stopped on candidates. */
async function candidates() {
	const t = await answerTicket({ images: [CYAN] });
	await answerBlock(t, { images: CANDIDATES });
	admin = await answerPage(t);
	return { t, page: admin.page };
}

/** The ticket page shows the owner's picture. */
const onPage = (page: Page) =>
	waitFor(
		async () =>
			(await answerCount(
				page,
				await answerShown(ticketDetail(page).locator("img")),
				MAGENTA,
			)) > 0,
		"the ticket page shows the owner's picture",
		5000,
	);

/** The attached picture shows in the form before it is sent. */
async function pasted(page: Page) {
	await pasteImage(answerBox(page), ownerFile());
	await onPage(page);
}

async function chosen(page: Page) {
	const [chooser] = await Promise.all([
		page.waitForEvent("filechooser", { timeout: 5000 }),
		button(ticketDetail(page), ANSWER.attach).click({ timeout: 5000 }),
	]);
	await chooser.setFiles(ownerFile());
	await onPage(page);
}

/** The session got the picture, and the ticket keeps it over a page reload. */
async function keptAndSent(t: AnswerTicket, page: Page, text: string) {
	const r = await answerSent(t);
	assert.ok(r.answer.includes(text), r.answer);
	assert.equal(
		await answerCount(page, r.images, MAGENTA),
		1,
		"the message to the session holds the picture",
	);
	await page.reload();
	await openTicket(page, t.id);
	await onPage(page);
}

describe("pictures in the owner's answer (FOX-218)", () => {
	test("change this one with a pasted picture: the session's message holds it, and the ticket page shows it after sending [FOX-218 AC4]", async () => {
		const { t, page } = await candidates();
		await answerPick(page, 1);
		await answerWrite(page, "燈罩照這張");
		await pasted(page);
		await answerPress(page, ANSWER.change);
		await keptAndSent(t, page, "燈罩照這張");
	});

	test("none of them with a chosen picture file: the session's message holds it, and the ticket page shows it after sending [FOX-218 AC4]", async () => {
		const { t, page } = await candidates();
		await answerWrite(page, "要像這張");
		await chosen(page);
		await answerPress(page, ANSWER.redraw);
		await keptAndSent(t, page, "要像這張");
	});

	test("a picture still being shrunk when the owner sends goes along [FOX-218 AC4]", async () => {
		const { t, page } = await candidates();
		await answerWrite(page, "要像這張");
		await page.evaluate(() => {
			const real = window.createImageBitmap.bind(window);
			window.createImageBitmap = (async (file: Blob) => {
				await new Promise((r) => setTimeout(r, 1000));
				return real(file);
			}) as typeof window.createImageBitmap;
		});
		await pasteImage(answerBox(page), ownerFile());
		await answerPress(page, ANSWER.redraw);
		await keptAndSent(t, page, "要像這張");
	});

	test("after a further blocker, a brand-new session on another runner takes the ticket over: its first message and its reference folder hold the picture, with the ticket's own [FOX-218 AC4]", async () => {
		const { t, page } = await candidates();
		await answerWrite(page, "要像這張");
		await pasted(page);
		await answerPress(page, ANSWER.redraw);
		await answerSent(t);
		const { w } = t.a;
		const sid = await answerTakeover(t);
		const first = await answerReceived(w, "rho", sid, 1);
		const disk = await answerOnDisk(w, "rho", sid);
		for (const [where, images] of [
			["the first message", first.images],
			["the reference folder", disk],
		] as const)
			for (const color of [CYAN, MAGENTA])
				assert.equal(
					await answerCount(page, images, color),
					1,
					`${where} holds ${color === CYAN ? "the ticket's" : "the owner's"} picture`,
				);
	});
});
