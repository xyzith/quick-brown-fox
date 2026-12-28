import { readFile } from "node:fs/promises";
import {
	IMAGE_MAX_BYTES,
	type ImageAttachment,
	imageCountProblem,
	SHRINK_MAX_EDGE,
	SHRINK_WEBP_QUALITY,
	sniffImage,
} from "@fox/shared";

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
 * Small WebP copies of the pictures a blocker shows (FOX-176), in order; all of
 * them together fit IMAGE_MAX_BYTES, each getting the same share. Chromium
 * draws them (the one the browser tests use): it reads every format, SVG too,
 * and no machine is sure to have another image tool.
 */
export async function shrinkImages(
	paths: string[],
): Promise<ImageAttachment[]> {
	const problem = imageCountProblem(paths.length, 0, "blocker");
	if (problem) throw new Error(problem);
	const urls: string[] = [];
	for (const p of paths) urls.push(await dataUrl(p));
	const share = Math.floor(IMAGE_MAX_BYTES / paths.length);
	const { chromium } = await import("playwright");
	const browser = await chromium.launch().catch((e: Error) => {
		throw new Error(
			`cannot shrink the images, Chromium did not start (install it on this runner: cd runner && npx playwright install chromium): ${e.message.split("\n")[0]}`,
		);
	});
	try {
		const page = await browser.newPage();
		const out: ImageAttachment[] = [];
		for (const [i, url] of urls.entries()) {
			const data = await page
				.evaluate(shrinkInPage, {
					url,
					share,
					maxEdge: SHRINK_MAX_EDGE,
					quality: SHRINK_WEBP_QUALITY,
				})
				.catch((e: Error) => {
					throw new Error(
						`cannot shrink ${paths[i]}: ${e.message.split("\n")[0]}`,
					);
				});
			out.push({ mediaType: "image/webp", data });
		}
		return out;
	} finally {
		await browser.close();
	}
}

/** Runs in the page: no named inner function (tsx would wrap it in a helper the page lacks). */
async function shrinkInPage(o: {
	url: string;
	share: number;
	maxEdge: number;
	quality: number;
}): Promise<string> {
	const img = new Image();
	img.src = o.url;
	await img.decode();
	// An SVG with no size of its own counts as a square.
	const w = img.naturalWidth || o.maxEdge;
	const h = img.naturalHeight || o.maxEdge;
	const long = Math.max(w, h);
	let edge = o.url.startsWith("data:image/svg")
		? o.maxEdge
		: Math.min(long, o.maxEdge);
	for (;;) {
		const cw = Math.max(1, Math.round((w * edge) / long));
		const ch = Math.max(1, Math.round((h * edge) / long));
		const canvas = new OffscreenCanvas(cw, ch);
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("no 2d canvas");
		ctx.imageSmoothingQuality = "high";
		ctx.drawImage(img, 0, 0, cw, ch);
		const blob = await canvas.convertToBlob({
			type: "image/webp",
			quality: o.quality,
		});
		if (blob.size <= o.share) {
			// In Chromium, not yet in Node 22's types.
			const bytes = new Uint8Array(await blob.arrayBuffer()) as Uint8Array & {
				toBase64(): string;
			};
			return bytes.toBase64();
		}
		edge *= 0.75;
	}
}
