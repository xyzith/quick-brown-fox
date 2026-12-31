/**
 * FOX-340: animations with many cells on an art ticket's blocker. Makes the
 * cells (each picture a flat colour of its own under noise, so it is known
 * again after compression, and the noise gives it its weight), and reads what
 * the ticket page shows big: which picture, how large, for how long, and from
 * which address. The addresses are found at run time, never assumed.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SHRINK_WEBP_QUALITY } from "@fox/shared";
import type { Locator, Page } from "playwright";
import type { AnswerTicket } from "./art-answer.ts";
import { launchBrowser } from "./browser.ts";
import type { FinishWorld } from "./finish-world.ts";
import { noisyPng } from "./png.mjs";
import { button } from "./tickets-ui.ts";

type Rgb = [number, number, number];

const LEVELS = [32, 96, 160, 208];
/** Picture `k`'s colour (0..63), at least 48 levels from any other's in some channel. */
const pictureColor = (k: number): Rgb => [
	LEVELS[k % 4] as number,
	LEVELS[Math.floor(k / 4) % 4] as number,
	LEVELS[Math.floor(k / 16) % 4] as number,
];

/** Which picture a decoded mean colour is of. */
function pictureOf(mean: number[]): number {
	let best = 0;
	let least = Number.POSITIVE_INFINITY;
	for (let k = 0; k < 64; k++) {
		const far = pictureColor(k).reduce(
			(sum, v, c) => sum + Math.abs(v - (mean[c] as number)),
			0,
		);
		if (far < least) [best, least] = [k, far];
	}
	return best;
}

/** PNGs of the pictures `from`..`from + n - 1`; more `noise` weighs more. */
export const picturePngs = (
	n: number,
	w: number,
	h: number,
	noise: number,
	from = 0,
) =>
	Array.from({ length: n }, (_, k) =>
		noisyPng(w, h, noise, from + k + 1, pictureColor(from + k)),
	);

/** Bytes of the PNGs together as WebP at the blocker's quality. */
export async function webpWeight(pngs: Buffer[]): Promise<number> {
	const page = await (await launchBrowser()).newPage();
	try {
		let total = 0;
		for (const png of pngs)
			total += await page.evaluate(
				async ({ url, quality }) => {
					const img = new Image();
					img.src = url;
					await img.decode();
					const w = img.naturalWidth;
					const h = img.naturalHeight;
					const c = new OffscreenCanvas(w, h);
					const g = c.getContext("2d");
					if (!g) throw new Error("no 2d context");
					g.drawImage(img, 0, 0, w, h);
					return (await c.convertToBlob({ type: "image/webp", quality })).size;
				},
				{
					url: `data:image/png;base64,${png.toString("base64")}`,
					quality: SHRINK_WEBP_QUALITY,
				},
			);
		return total;
	} finally {
		await page.close();
	}
}

/** One cell: which of the pictures it shows, and for how long. */
export interface Cell {
	picture: number;
	ms: number;
}

/** Writes the pictures as `name-N.png`; their files, in order. */
export async function pictureFiles(
	t: AnswerTicket,
	name: string,
	pngs: Buffer[],
): Promise<string[]> {
	const files = pngs.map((_, k) => join(t.a.w.dir, `${name}-${k + 1}.png`));
	for (const [k, png] of pngs.entries())
		await writeFile(files[k] as string, png);
	return files;
}

/** The value of `--image` for an animation of these cells. */
export const cellsFlag = (files: string[], cells: Cell[]) =>
	cells.map((c) => `${files[c.picture]}:${c.ms}`).join(",");

/** Opens the thumbnail `thumb` big: the dialog. */
export async function bigOpen(page: Page, thumb: Locator): Promise<Locator> {
	await thumb.click();
	const big = page.locator("dialog.lightbox");
	await big.waitFor();
	return big;
}

export async function bigClose(page: Page, big: Locator) {
	await page.keyboard.press("Escape");
	await big.waitFor({ state: "detached" });
}

export interface BigPicture {
	/** "560x800" */
	size: string;
	/** The picture by its colour. */
	picture: number;
	/** The image element's address. */
	src: string;
}

/** What the big picture shows now, decoded. */
export async function bigNow(big: Locator): Promise<BigPicture> {
	const { size, mean, src } = await big.locator("img").evaluate(async (el) => {
		const img = el as HTMLImageElement;
		await img.decode();
		const g = new OffscreenCanvas(16, 16).getContext("2d");
		if (!g) throw new Error("no 2d context");
		g.drawImage(img, 0, 0, 16, 16);
		const px = g.getImageData(0, 0, 16, 16).data;
		return {
			size: `${img.naturalWidth}x${img.naturalHeight}`,
			mean: [0, 1, 2].map(
				(c) => px.reduce((n, v, k) => (k % 4 === c ? n + v : n), 0) / 256,
			),
			src: img.currentSrc,
		};
	});
	return { size, picture: pictureOf(mean), src };
}

/** Every cell of the open animation of `n` cells, in playing order; it stays paused. */
export async function bigCells(big: Locator, n: number): Promise<BigPicture[]> {
	await button(big, "Pause").click();
	const said = /Frame (\d+) of (\d+)/.exec((await big.textContent()) ?? "");
	assert.equal(said?.[2], String(n), "how many frames the big picture has");
	const first = Number(said?.[1]) - 1;
	const cells: BigPicture[] = new Array(n);
	for (let k = 0; k < n; k++) {
		const at = (first + k) % n;
		await big.getByText(`Frame ${at + 1} of ${n}`, { exact: true }).waitFor();
		cells[at] = await bigNow(big);
		await button(big, "Next frame").click();
	}
	return cells;
}

/**
 * How long each cell of the open, paused animation shows while it plays: the
 * shortest of `loops` rounds, since a busy machine only ever makes one longer.
 */
export async function bigTimes(
	big: Locator,
	n: number,
	loops: number,
): Promise<number[]> {
	await button(big, "Play").click();
	return big.evaluate(
		(el, { n, loops }) =>
			new Promise<number[]>((resolve) => {
				const least: number[] = new Array(n).fill(Number.POSITIVE_INFINITY);
				let at = -1;
				let since = 0;
				let left = n * loops;
				const watch = new MutationObserver(() => {
					const now = performance.now();
					const m = /Frame (\d+) of/.exec(el.textContent ?? "");
					const next = Number(m?.[1]) - 1;
					if (next === at) return;
					// The first change only starts the clock.
					if (at >= 0) {
						least[at] = Math.min(least[at] as number, now - since);
						left--;
					}
					at = next;
					since = now;
					if (left > 0) return;
					watch.disconnect();
					resolve(least);
				});
				watch.observe(el, {
					childList: true,
					characterData: true,
					subtree: true,
				});
			}),
		{ n, loops },
	);
}

/** The bytes at a picture's address, read as the owner. */
export async function pictureBytes(
	src: string,
	headers: Record<string, string>,
): Promise<Buffer> {
	const res = await fetch(src, { headers });
	assert.equal(res.status, 200, `the owner reads ${src}`);
	return Buffer.from(await res.arrayBuffer());
}

/** How many of `pictures` are anywhere in the hub's database, as bytes or base64. */
export function picturesStored(w: FinishWorld, pictures: Buffer[]): number {
	const db = new DatabaseSync(join(w.dir, "hub.db"), { readOnly: true });
	try {
		const values: (string | Buffer)[] = [];
		for (const { name } of db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
			.all())
			for (const row of db.prepare(`SELECT * FROM "${name}"`).all())
				for (const v of Object.values(row))
					if (typeof v === "string") values.push(v);
					else if (v instanceof Uint8Array) values.push(Buffer.from(v));
		return pictures.filter((p) => {
			const text = p.toString("base64");
			return values.some((v) =>
				typeof v === "string" ? v.includes(text) : v.includes(p),
			);
		}).length;
	} finally {
		db.close();
	}
}
