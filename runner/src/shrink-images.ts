import { readFile } from "node:fs/promises";
import {
	ANIMATION_MAX_BYTES,
	type BlockerImage,
	IMAGE_MAX_BYTES,
	imageCountProblem,
	SHRINK_MAX_EDGE,
	SHRINK_WEBP_QUALITY,
	sniffImage,
} from "@fox/shared";

/** A picture file, or the cells of an animation in playing order (FOX-293). */
export type ImageFiles = string | { file: string; ms: number }[];

/** The picture as a data URL, or an error that names the file. */
async function dataUrl(path: string): Promise<string> {
	let bytes: Buffer;
	try {
		bytes = await readFile(path);
	} catch (e) {
		throw new Error(`cannot read image ${path}: ${(e as Error).message}`);
	}
	const type =
		sniffImage(bytes) ??
		(/<svg[\s>]/.test(bytes.toString("utf8")) ? "image/svg+xml" : undefined);
	if (!type)
		throw new Error(`${path} is not an image (PNG, JPEG, WebP, GIF or SVG)`);
	return `data:${type};base64,${bytes.toString("base64")}`;
}

/**
 * Small WebP copies of the pictures a blocker shows (FOX-176), in order; each
 * fits its size cap by itself (FOX-312): IMAGE_MAX_BYTES, or for an animation
 * ANIMATION_MAX_BYTES, its different cells together (FOX-340). Chromium draws them (the one the browser tests use): it reads every format, SVG too, and no machine is sure to have another image tool.
 */
export async function shrinkImages(
	images: ImageFiles[],
): Promise<BlockerImage[]> {
	const problem = imageCountProblem(images.length, 0, "blocker");
	if (problem) throw new Error(problem);
	const groups: { img: ImageFiles; paths: string[]; urls: string[] }[] = [];
	for (const img of images) {
		const paths = typeof img === "string" ? [img] : img.map((c) => c.file);
		const urls: string[] = [];
		for (const p of paths) urls.push(await dataUrl(p));
		groups.push({ img, paths, urls });
	}
	const { chromium } = await import("playwright");
	const browser = await chromium.launch().catch((e: Error) => {
		throw new Error(
			`cannot shrink the images, Chromium did not start (install it on this runner: cd runner && npx playwright install chromium): ${e.message.split("\n")[0]}`,
		);
	});
	try {
		const page = await browser.newPage();
		const out: BlockerImage[] = [];
		for (const { img, paths, urls } of groups) {
			// A repeated cell is drawn, and counted, once.
			const distinct = [...new Set(urls)];
			const small = await page
				.evaluate(shrinkInPage, {
					urls: distinct,
					budget:
						typeof img === "string" ? IMAGE_MAX_BYTES : ANIMATION_MAX_BYTES,
					maxEdge: SHRINK_MAX_EDGE,
					quality: SHRINK_WEBP_QUALITY,
				})
				.catch((e: Error) => {
					throw new Error(
						`cannot shrink ${paths.join(", ")}: ${e.message.split("\n")[0]}`,
					);
				});
			const pic = (k: number) => ({
				mediaType: "image/webp",
				data: small[distinct.indexOf(urls[k])],
			});
			out.push(
				typeof img === "string"
					? pic(0)
					: { cells: img.map(({ ms }, k) => ({ ...pic(k), ms })) },
			);
		}
		return out;
	} finally {
		await browser.close();
	}
}

/**
 * Runs in the page: no named inner function (tsx would wrap it in a helper the
 * page lacks). The pictures of one group share one scale, so the cells of an
 * animation do not change size while it plays.
 */
async function shrinkInPage(o: {
	urls: string[];
	budget: number;
	maxEdge: number;
	quality: number;
}): Promise<string[]> {
	const pics: { img: HTMLImageElement; w: number; h: number }[] = [];
	let scale = Number.POSITIVE_INFINITY;
	for (const url of o.urls) {
		const img = new Image();
		img.src = url;
		await img.decode();
		// An SVG with no size of its own counts as a square.
		const w = img.naturalWidth || o.maxEdge;
		const h = img.naturalHeight || o.maxEdge;
		pics.push({ img, w, h });
		const fit = o.maxEdge / Math.max(w, h);
		scale = Math.min(
			scale,
			url.startsWith("data:image/svg") ? fit : Math.min(1, fit),
		);
	}
	for (;;) {
		const blobs: Blob[] = [];
		let total = 0;
		for (const { img, w, h } of pics) {
			const cw = Math.max(1, Math.round(w * scale));
			const ch = Math.max(1, Math.round(h * scale));
			const canvas = new OffscreenCanvas(cw, ch);
			const ctx = canvas.getContext("2d");
			if (!ctx) throw new Error("no 2d canvas");
			ctx.imageSmoothingQuality = "high";
			ctx.drawImage(img, 0, 0, cw, ch);
			const blob = await canvas.convertToBlob({
				type: "image/webp",
				quality: o.quality,
			});
			blobs.push(blob);
			total += blob.size;
			if (total > o.budget) break;
		}
		if (total <= o.budget) {
			const out: string[] = [];
			for (const blob of blobs) {
				// In Chromium, not yet in Node 22's types.
				const bytes = new Uint8Array(await blob.arrayBuffer()) as Uint8Array & {
					toBase64(): string;
				};
				out.push(bytes.toBase64());
			}
			return out;
		}
		scale *= 0.75;
	}
}
