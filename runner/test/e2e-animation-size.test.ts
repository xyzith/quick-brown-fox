/**
 * FOX-340: an animation with many cells stays sharp on the ticket page. Its
 * different pictures, more than one frame to the hub holds, arrive in parts and
 * play at their own size, in order.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Locator } from "playwright";
import {
	bigCells,
	bigOpen,
	bigTimes,
	type Cell,
	cellsFlag,
	pictureFiles,
	picturePngs,
	webpWeight,
} from "./fixtures/animation-pictures.ts";
import { answerPage, answerTicket, blockWith } from "./fixtures/art-answer.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import { finishSetup, finishTeardown } from "./fixtures/finish-world.ts";
import { ticketDetail } from "./fixtures/tickets-ui.ts";

const MB = 1024 * 1024;
const [W, H] = [560, 800];
/** Noise that makes a 560x800 picture about 40 KB. */
const NOISE = 18;

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-animation-size-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

/** 75 cells of 50 pictures: all of them once, then every other one again, backwards. */
const CELLS: Cell[] = Array.from({ length: 75 }, (_, k) => ({
	picture: k < 50 ? k : 48 - 2 * (k - 50),
	ms: [30, 110, 70][(k + Math.floor(k / 3)) % 3] as number,
}));

/** The 50 pictures of CELLS, about 2 MB compressed. */
async function fiftyPictures(say: (text: string) => void) {
	const pngs = picturePngs(50, W, H, NOISE);
	const weight = await webpWeight(pngs);
	say(`50 different pictures: ${weight} bytes compressed`);
	assert.ok(weight > 1.7 * MB && weight < 2.3 * MB, `about 2 MB: ${weight}`);
	return pngs;
}

const image = (scope: Locator, name: string) =>
	scope.getByRole("img", { name, exact: true });

describe("many-cell animations on the ticket page (FOX-340)", () => {
	test("50 different 560x800 pictures played as 75 cells: opened big, every cell is 560x800, in the order and for the time given [FOX-340 AC1]", async (c) => {
		const t = await answerTicket();
		const pngs = await fiftyPictures((s) => c.diagnostic(s));
		const files = await pictureFiles(t, "type", pngs);
		await blockWith(t, ["--image", cellsFlag(files, CELLS)]);
		admin = await answerPage(t);
		const { page } = admin;
		const big = await bigOpen(page, image(ticketDetail(page), "Image 1"));
		const cells = await bigCells(big, CELLS.length);
		assert.deepEqual(
			cells.map((x) => x.picture),
			CELLS.map((x) => x.picture),
			"which picture each cell shows",
		);
		const times = await bigTimes(big, CELLS.length, 2);
		const off = times.flatMap((ms, k) => {
			const want = CELLS[k]?.ms as number;
			return ms > want - 5 && ms < want + 30
				? []
				: [`frame ${k + 1}: ${Math.round(ms)} ms, not ${want}`];
		});
		assert.deepEqual(off, [], "how long each cell shows");
		assert.deepEqual(
			[...new Set(cells.map((x) => x.size))],
			[`${W}x${H}`],
			"the resolution of every cell",
		);
	});
});
