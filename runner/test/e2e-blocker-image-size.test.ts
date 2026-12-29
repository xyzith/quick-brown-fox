/**
 * FOX-312: how sharp the pictures of an art ticket's blocker are when the
 * owner opens them big on the ticket page. Each picture (an animation is one)
 * has the size cap to itself, however many the blocker shows.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { SHRINK_WEBP_QUALITY } from "@fox/shared";
import type { Locator, Page } from "playwright";
import { artBlocked } from "./fixtures/art.ts";
import {
	type AnswerTicket,
	answerPage,
	answerTicket,
	COMPARE,
	ROUND,
} from "./fixtures/art-answer.ts";
import {
	type AdminPage,
	closeBrowser,
	launchBrowser,
} from "./fixtures/browser.ts";
import { finishSetup, finishTeardown } from "./fixtures/finish-world.ts";
import { noisyPng } from "./fixtures/png.mjs";
import { button, ticketDetail } from "./fixtures/tickets-ui.ts";
import { runnerCli, waitFor } from "./fixtures/util.ts";

const CAP = 512 * 1024;
const CANDIDATES = 8;
const COMPARISONS = 2;
const CELLS = 12;
const CELL_EDGE = 512;

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-blocker-image-size-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

/** Bytes of each PNG as a WebP at the blocker's quality and its own resolution. */
async function webpSizes(pngs: Buffer[]): Promise<number[]> {
	const page = await (await launchBrowser()).newPage();
	try {
		const sizes: number[] = [];
		for (const png of pngs)
			sizes.push(
				await page.evaluate(
					async ({ url, quality }) => {
						const img = new Image();
						img.src = url;
						await img.decode();
						const c = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
						c.getContext("2d")?.drawImage(img, 0, 0);
						return (await c.convertToBlob({ type: "image/webp", quality }))
							.size;
					},
					{
						url: `data:image/png;base64,${png.toString("base64")}`,
						quality: SHRINK_WEBP_QUALITY,
					},
				),
			);
		return sizes;
	} finally {
		await page.close();
	}
}

/** The session stops on a blocker with the pictures these flags name. */
async function block(t: AnswerTicket, flags: string[]) {
	const r = await runnerCli(t.env, [
		"ticket",
		"blocker",
		"--where",
		ROUND,
		"--need",
		"Say which lamp.",
		...flags,
	]);
	assert.equal(r.code, 0, `ticket blocker: ${r.stderr}`);
	await artBlocked(t.a, t.id, ROUND);
}

/** The owner clicks the thumbnail `name`: the big picture's dialog. */
async function openBig(page: Page, name: string): Promise<Locator> {
	await ticketDetail(page).getByRole("img", { name, exact: true }).click();
	const big = page.locator("dialog.lightbox");
	await big.waitFor();
	return big;
}

async function closeBig(page: Page, big: Locator) {
	await page.keyboard.press("Escape");
	await big.waitFor({ state: "detached" });
}

/** The picture the dialog shows now, decoded. */
const shown = (big: Locator) =>
	big.locator("img").evaluate(async (el) => {
		const img = el as HTMLImageElement;
		await img.decode();
		return { w: img.naturalWidth, h: img.naturalHeight };
	});

/** Every frame's resolution in the open animation, in playing order. */
async function frameSizes(big: Locator): Promise<string[]> {
	await button(big, "Pause").click();
	const sizes: string[] = [];
	while (sizes.filter(Boolean).length < CELLS) {
		const at = await waitFor(async () => {
			const text = (await big.textContent()) ?? "";
			const m = /Frame (\d+) of (\d+)/.exec(text);
			assert.equal(m?.[2], String(CELLS), text);
			return !sizes[Number(m?.[1]) - 1] && Number(m?.[1]);
		}, "a frame not seen yet");
		const { w, h } = await shown(big);
		sizes[at - 1] = `${w}x${h}`;
		await button(big, "Next frame").click();
	}
	return sizes;
}

describe("the resolution of a blocker's big pictures (FOX-312)", () => {
	test("8 animated candidates and 2 animated comparisons, each under 512 KB: every frame opens at its own 512x512 [FOX-312 AC1]", async (c) => {
		const t = await answerTicket();
		const flags: string[] = [];
		const totals: number[] = [];
		for (let n = 0; n < CANDIDATES + COMPARISONS; n++) {
			const cells = Array.from({ length: CELLS }, (_, k) =>
				noisyPng(CELL_EDGE, CELL_EDGE, 16, n * CELLS + k + 1),
			);
			totals.push((await webpSizes(cells)).reduce((a, b) => a + b, 0));
			const parts: string[] = [];
			for (const [k, png] of cells.entries()) {
				const file = join(t.a.w.dir, `walk-${n + 1}-${k + 1}.png`);
				await writeFile(file, png);
				parts.push(`${file}:80`);
			}
			flags.push(n < CANDIDATES ? "--image" : COMPARE, parts.join(","));
		}
		c.diagnostic(`compressed animations: ${totals.join(", ")} bytes`);
		for (const size of totals)
			assert.ok(size > 150_000 && size < CAP, `one animation: ${size} bytes`);

		await block(t, flags);
		admin = await answerPage(t);
		const { page } = admin;
		const names = [
			...Array.from({ length: CANDIDATES }, (_, i) => `Image ${i + 1}`),
			...Array.from({ length: COMPARISONS }, (_, i) => `Comparison ${i + 1}`),
		];
		const got: Record<string, string> = {};
		const want: Record<string, string> = {};
		for (const name of names) {
			const big = await openBig(page, name);
			got[name] = (await frameSizes(big)).join(" ");
			want[name] = Array(CELLS).fill(`${CELL_EDGE}x${CELL_EDGE}`).join(" ");
			await closeBig(page, big);
		}
		assert.deepEqual(got, want, "the resolution of every frame, opened big");
	});
});
