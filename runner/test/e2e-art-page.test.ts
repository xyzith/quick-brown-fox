/**
 * FOX-176: an art ticket on the web page. The candidates beside the blocker,
 * numbered, compressed, big on a click, and the owner's reply; the note on
 * each confirmed criterion, without which it is not handed in.
 * Helpers: fixtures/art.ts.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { decodedSize, IMAGE_MAX_BYTES } from "@fox/shared";
import type { Locator } from "playwright";
import { controlSocket } from "../src/paths.ts";
import { agentPage } from "./fixtures/agents.ts";
import {
	artHandedIn,
	artReady,
	artRound,
	artWorld,
	blockerImages,
} from "./fixtures/art.ts";
import { ART_COLORS, ART_COUNT } from "./fixtures/art-script.mjs";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishSetup,
	finishTeardown,
	finishTicket,
} from "./fixtures/finish-world.ts";
import { runningOn, sessionInitLine } from "./fixtures/reassign.ts";
import { criterionRow, ticketAc } from "./fixtures/ticket-kind.ts";
import { button, openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";
import { runnerCli, waitFor } from "./fixtures/util.ts";

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-art-page-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

async function ticketPage(w: FinishWorld, id: number) {
	admin = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
	await openTicket(admin.page, id);
	return admin.page;
}

/** Which of ART_COLORS an image's middle is nearest to. */
const nearestColor = (img: Locator) =>
	img.evaluate(async (el, colors) => {
		const i = el as HTMLImageElement;
		await i.decode();
		const g = new OffscreenCanvas(16, 16).getContext("2d");
		if (!g) throw new Error("no 2d context");
		g.drawImage(i, 0, 0, 16, 16);
		const { data } = g.getImageData(4, 4, 8, 8);
		const mean = [0, 1, 2].map(
			(c) => data.reduce((n, v, k) => (k % 4 === c ? n + v : n), 0) / 64,
		);
		const far = colors.map((rgb) =>
			rgb.reduce((n, v, c) => n + (v - mean[c]) ** 2, 0),
		);
		return far.indexOf(Math.min(...far));
	}, ART_COLORS);

describe("an art ticket on the page (FOX-176)", () => {
	test("the blocker shows the candidates as numbered thumbnails, compressed within the cap; a click shows one big; the owner replies there [FOX-176 AC6]", async () => {
		const a = await artWorld();
		const id = await artReady(a, "a portrait of Aria", {
			order: { character: "aria", path: "assets/aria.png" },
		});
		await artRound(a, id, 1);
		// Each original alone is over the cap (1024x1024 of noise).
		const bytes = blockerImages(finishTicket(a.w, id)).reduce(
			(n, i) => n + decodedSize(i.data),
			0,
		);
		assert.ok(bytes > 0 && bytes <= IMAGE_MAX_BYTES, `${bytes} bytes in all`);

		const page = await ticketPage(a.w, id);
		const blocker = ticketDetail(page).locator("div.blocker");
		const thumbs = blocker.locator("fox-thumbs img.thumb");
		await waitFor(
			async () => (await thumbs.count()) === ART_COUNT,
			`${ART_COUNT} thumbnails beside the blocker`,
		);
		const numbers = await blocker
			.locator("fox-thumbs .thumb-number")
			.allTextContents();
		assert.deepEqual(
			numbers.map((s) => s.trim()),
			ART_COLORS.map((_, i) => `${i + 1}`),
		);
		for (let i = 0; i < ART_COUNT; i++)
			assert.equal(
				await nearestColor(thumbs.nth(i)),
				i,
				`image ${i + 1}'s place`,
			);

		const small = await thumbs.nth(2).boundingBox();
		await thumbs.nth(2).click();
		const big = page.locator("dialog.lightbox img");
		await big.waitFor({ timeout: 5000 });
		assert.equal(await nearestColor(big), 2, "the one clicked");
		const large = await big.boundingBox();
		assert.ok(
			small && large && large.width > small.width * 1.5,
			`big: ${large?.width} against ${small?.width}`,
		);
		await page.keyboard.press("Escape");
		await big.waitFor({ state: "detached", timeout: 5000 });

		await ticketDetail(page)
			.getByRole("textbox", { name: "Your answer", exact: true })
			.fill("3 號，頭髮改短");
		await button(ticketDetail(page), "Send answer").click();
		await artRound(a, id, 2);
		await waitFor(
			async () =>
				(await thumbs.count()) === ART_COUNT &&
				(await nearestColor(thumbs.first())) === 1,
			"the page shows round 2's candidates",
		);
	});

	test("ticket status review is refused naming the criteria not confirmed yet; once all are, it goes to review and the page shows each one's note [FOX-176 AC12]", async () => {
		const a = await artWorld();
		const id = await artReady(a, "a portrait of Aria", {
			acceptance: [
				"Given the ticket is done, Then assets/aria.png is 1024x1024",
				"Given assets/aria.png, Then it is Aria in the usual style",
			],
		});
		const sid = await runningOn(a.w, id, "nova");
		const env = (await sessionInitLine(a.w, "nova", sid)).foxEnv;
		const review = () => runnerCli(env, ["ticket", "status", "review"]);
		const notes = ["1024x1024, measured", "the coat and the hair match"];
		const confirm = async (n: number) => {
			const r = await ticketAc(env, [
				`AC${n}`,
				"--checked",
				"--note",
				notes[n - 1],
			]);
			assert.equal(r.code, 0, r.stderr);
		};
		await confirm(1);
		const refused = await review();
		assert.notEqual(refused.code, 0, "refused");
		assert.match(refused.stderr, /\bAC2\b/);
		assert.doesNotMatch(refused.stderr, /\bAC1\b/);
		assert.equal(finishTicket(a.w, id).status, "running");
		await confirm(2);
		const ok = await review();
		assert.equal(ok.code, 0, ok.stderr);
		await artHandedIn(a.w, id);

		const page = await ticketPage(a.w, id);
		for (const [i, note] of notes.entries()) {
			const row = criterionRow(page, `AC${i + 1}`);
			await row.waitFor({ timeout: 5000 });
			const text = (await row.textContent()) ?? "";
			assert.match(text, /Review-checked/);
			assert.ok(text.includes(note), text);
		}
	});
});
