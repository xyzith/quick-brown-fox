/** The installed app's icons (FOX-222): downloading what the manifest lists, and measuring a PNG's cutout in Chromium. */
import assert from "node:assert/strict";
import type { Page } from "playwright";
import { ownerHeaders } from "./access.ts";

export interface ManifestIcon {
	url: URL;
	sizes: string;
	purposes: string[];
	status: number;
	type: string | null;
	png: Buffer;
}

/** The icons of the manifest `page` (/admin) links to, downloaded as the owner. */
export async function manifestIcons(page: Page): Promise<ManifestIcon[]> {
	const headers = await ownerHeaders();
	const manifestUrl = await page
		.locator('link[rel="manifest"]')
		.evaluate((l) => (l as HTMLLinkElement).href);
	const res = await fetch(manifestUrl, { headers });
	assert.equal(res.status, 200, manifestUrl);
	const manifest = (await res.json()) as {
		icons: { src: string; sizes: string; purpose?: string }[];
	};
	return Promise.all(
		manifest.icons.map(async ({ src, sizes, purpose = "any" }) => {
			const url = new URL(src, manifestUrl);
			const r = await fetch(url, { headers });
			return {
				url,
				sizes,
				purposes: purpose.split(/\s+/),
				status: r.status,
				type: r.headers.get("content-type"),
				png: Buffer.from(await r.arrayBuffer()),
			};
		}),
	);
}

/** Whether `icon` is the splash screen's (FOX-265); its file name says so. */
export const isSplash = (icon: ManifestIcon) =>
	/splash[^/]*$/.test(icon.url.pathname);

/** Fails unless `icon` was served as a PNG of its declared size, under the current icon version. */
export function checkIconFile({ url, sizes, status, type, png }: ManifestIcon) {
	const at = url.pathname;
	assert.match(at, /^\/admin\/assets\/icons-4\/[^/]+$/);
	assert.equal(status, 200, at);
	assert.equal(type, "image/png", at);
	assert.equal(
		png.toString("hex", 0, 8),
		"89504e470d0a1a0a",
		`${at}: PNG signature`,
	);
	assert.equal(
		`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`,
		sizes,
		`${at}: real size`,
	);
}

/** What `measureCutout` compares pixels with. Colours are RGB, tolerances per channel. */
const CUTOUT = {
	/** #141413, the background that was cut away. */
	oldBackground: [0x14, 0x14, 0x13],
	/** Up to rgb(44,44,43). The eyelash, about rgb(74,40,19), is redder. */
	oldTolerance: 24,
	/** #f5efe6, the maskable icons' background. */
	newBackground: [0xf5, 0xef, 0xe6],
	newTolerance: 4,
	/**
	 * For what is left of `newBackground` on the outline, blended with the hair
	 * or the skin (its blue is 71 away). The white of the ears and the eye is
	 * this near too, but never on the outline: hair at least 8 pixels wide is
	 * around it.
	 */
	residueTolerance: 40,
	/** Fainter pixels do not count as residue: their colour is rounded too much. */
	residueMinAlpha: 8,
	/** Diameter of the circle a maskable icon's subject stays in, of the width. */
	safeDiameter: 0.8,
	/** Diameter of the circle in the middle that is all face and hair, of the width. */
	centreDiameter: 0.4,
	/** How far from the background a pixel still belongs to the outline, in pixels. */
	edge: 3,
	/**
	 * The outline is hair, rgb(168,103,47), or skin, rgb(252,199,159), so a
	 * smaller red there is left over from the old background.
	 */
	edgeMinRed: 140,
	/** Fainter pixels are not seen, and their colour is rounded too much to judge. */
	edgeMinAlpha: 32,
};

/** `png`'s RGBA bytes, decoded in the page with the colours untouched. */
export async function decodePng(page: Page, png: Buffer) {
	const { width, height, rgba } = await page.evaluate(async (b64) => {
		const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
		const bitmap = await createImageBitmap(new Blob([bytes]), {
			colorSpaceConversion: "none",
			premultiplyAlpha: "none",
		});
		const { width, height } = bitmap;
		const ctx = new OffscreenCanvas(width, height).getContext(
			"2d",
		) as OffscreenCanvasRenderingContext2D;
		ctx.drawImage(bitmap, 0, 0);
		const { data } = ctx.getImageData(0, 0, width, height);
		let binary = "";
		for (const byte of data) binary += String.fromCharCode(byte);
		return { width, height, rgba: btoa(binary) };
	}, png.toString("base64"));
	return { width, height, data: Buffer.from(rgba, "base64") };
}

/**
 * Counts `png`'s pixels. The background is what a flood from the borders
 * reaches through pixels that are fully transparent or, with
 * `background: "new"`, `newBackground`. `centreDiameter`: the circle in the
 * middle that is all face and hair, smaller where the subject is.
 */
export async function measureCutout(
	page: Page,
	png: Buffer,
	background: "transparent" | "new",
	centreDiameter = CUTOUT.centreDiameter,
) {
	const c = CUTOUT;
	const { width, height, data } = await decodePng(page, png);
	const near = (i: number, colour: number[], tolerance: number) =>
		colour.every((v, k) => Math.abs(data[i * 4 + k] - v) <= tolerance);
	const alpha = (i: number) => data[i * 4 + 3];
	const isBackground = (i: number) =>
		background === "transparent"
			? alpha(i) === 0
			: alpha(i) === 255 && near(i, c.newBackground, c.newTolerance);

	const flooded = new Uint8Array(width * height);
	const queue: number[] = [];
	const visit = (x: number, y: number) => {
		if (x < 0 || y < 0 || x >= width || y >= height) return;
		const i = y * width + x;
		if (flooded[i] || !isBackground(i)) return;
		flooded[i] = 1;
		queue.push(i);
	};
	for (let x = 0; x < width; x++) {
		visit(x, 0);
		visit(x, height - 1);
	}
	for (let y = 0; y < height; y++) {
		visit(0, y);
		visit(width - 1, y);
	}
	for (let i = queue.pop(); i !== undefined; i = queue.pop()) {
		const x = i % width;
		const y = (i - x) / width;
		visit(x - 1, y);
		visit(x + 1, y);
		visit(x, y - 1);
		visit(x, y + 1);
	}
	const onOutline = (x: number, y: number) => {
		for (let v = y - c.edge; v <= y + c.edge; v++)
			for (let u = x - c.edge; u <= x + c.edge; u++)
				if (u >= 0 && v >= 0 && u < width && v < height)
					if (flooded[v * width + u]) return true;
		return false;
	};

	const found = {
		/** Alphas of the four corners. */
		corners: [0, width - 1, (height - 1) * width, height * width - 1].map(
			alpha,
		),
		/** Share of all pixels that are background. */
		background: 0,
		/** Pixels not fully opaque, anywhere. */
		notOpaque: 0,
		/** Pixels not fully opaque that are neither background nor on the outline. */
		holes: 0,
		/** Visible pixels near the old background. */
		old: 0,
		/** Pixels of the outline near the new background; for a transparent icon. */
		newOnEdge: 0,
		/** Pixels of the new background's own colour, anywhere. */
		newAnywhere: 0,
		/** Pixels outside the safe circle that are not fully transparent. */
		paintedOutside: 0,
		/** Share of the outline's pixels that are dark. */
		darkEdge: 0,
		/** Pixels outside the safe circle that are not the new background. */
		strayOutside: 0,
		/** Share of the safe circle's pixels that are not background. */
		subject: 0,
		/** Pixels of the centre circle that are background or not opaque. */
		centreMissing: 0,
	};
	let inside = 0;
	let edge = 0;
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			const i = y * width + x;
			const a = alpha(i);
			const fromCentre =
				Math.hypot(x + 0.5 - width / 2, y + 0.5 - height / 2) / width;
			if (a < 255) found.notOpaque++;
			if (fromCentre > c.safeDiameter / 2) {
				if (!near(i, c.newBackground, c.newTolerance)) found.strayOutside++;
				if (a > 0) found.paintedOutside++;
			} else {
				inside++;
				if (!flooded[i]) found.subject++;
			}
			if (fromCentre <= centreDiameter / 2 && (flooded[i] || a < 255))
				found.centreMissing++;
			if (a > 0 && near(i, c.newBackground, c.newTolerance))
				found.newAnywhere++;
			if (flooded[i]) {
				found.background++;
				continue;
			}
			const outline = onOutline(x, y);
			if (a < 255 && !outline) found.holes++;
			if (
				outline &&
				a >= c.residueMinAlpha &&
				near(i, c.newBackground, c.residueTolerance)
			)
				found.newOnEdge++;
			if (a < c.edgeMinAlpha) continue;
			if (near(i, c.oldBackground, c.oldTolerance)) found.old++;
			if (!outline) continue;
			edge++;
			if (data[i * 4] < c.edgeMinRed) found.darkEdge++;
		}
	found.background /= width * height;
	found.subject /= inside;
	found.darkEdge /= edge;
	return found;
}

export const percent = (share: number) => `${(share * 100).toFixed(2)}%`;

/** Smallest share of the central 80% circle a maskable icon's subject fills (it filled 58% before). */
export const MIN_SUBJECT = 0.5;

/** Fails unless `icon` is opaque, #f5efe6 outside the safe circle, with the subject inside; returns its measures. */
export async function checkHomeIcon(page: Page, { url, png }: ManifestIcon) {
	const at = url.pathname;
	const found = await measureCutout(page, png, "new");
	assert.equal(found.notOpaque, 0, `${at}: pixels not opaque`);
	assert.equal(
		found.strayOutside,
		0,
		`${at}: pixels outside the circle that are not #f5efe6`,
	);
	assert.ok(
		found.subject >= MIN_SUBJECT,
		`${at}: the subject is ${percent(found.subject)} of the circle`,
	);
	return found;
}
