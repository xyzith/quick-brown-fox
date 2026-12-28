/**
 * FOX-140 end to end: the installed app's icons. The manifest is found through
 * the /admin page's <link rel="manifest">, its icons are downloaded as the
 * owner, and the maskable ones are decoded in Chromium and checked pixel by
 * pixel. The page's favicon is checked too. One hub with the web build, no
 * runner.
 */
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { after, before, test } from "node:test";
import type { Page } from "playwright";
import { ownerHeaders } from "./fixtures/access.ts";
import {
	checkIconFile,
	decodePng,
	isSplash,
	type ManifestIcon,
	manifestIcons,
} from "./fixtures/app-icons.ts";
import {
	buildWeb,
	closeBrowser,
	openAdmin,
	webDirs,
} from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";

/** What the pixels of a maskable icon are checked against. */
const LIMITS = {
	/** #f5efe6 (FOX-222) */
	background: [0xf5, 0xef, 0xe6],
	/** Largest difference from the background, per channel. */
	tolerance: 3,
	/** Diameter of the central circle the subject stays in, of the icon's width. */
	safeDiameter: 0.8,
};
/**
 * Smallest share of the circle's pixels that are not the background. Any
 * colours: the owner dropped AC2's accent blue when choosing the mascot.
 */
const MIN_SUBJECT_SHARE = 0.2;

let hub: TestHub | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let page: Page;
let icons: ManifestIcon[];

before(async () => {
	web = await webDirs();
	await buildWeb(web);
	hub = await startHub({ web, log: () => {} });
	({ page } = await openAdmin(hub.http, ownerHeaders));
	icons = await manifestIcons(page);
});

after(async () => {
	await closeBrowser();
	hub?.made.close();
	hub?.server.close();
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

test("every manifest icon is a PNG of its declared size under icons-4, with 192 and 512 for any and maskable [FOX-140 AC1]", () => {
	for (const icon of icons) checkIconFile(icon);
	for (const purpose of ["any", "maskable"])
		for (const size of ["192x192", "512x512"])
			assert.ok(
				icons.some((i) => i.purposes.includes(purpose) && i.sizes === size),
				`a ${purpose} icon of ${size}`,
			);
});

/** Counts `png`'s pixels by `LIMITS`. */
async function inspect(png: Buffer) {
	const { width, height, data } = await decodePng(page, png);
	const radius = (width * LIMITS.safeDiameter) / 2;
	const found = { transparent: 0, strayOutside: 0, inside: 0, subject: 0 };
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			const [r, g, b, a] = data.subarray((y * width + x) * 4);
			if (a !== 255) found.transparent++;
			const fromCentre = Math.hypot(x + 0.5 - width / 2, y + 0.5 - height / 2);
			const off = [r, g, b].some(
				(v, i) => Math.abs(v - LIMITS.background[i]) > LIMITS.tolerance,
			);
			if (fromCentre > radius) {
				if (off) found.strayOutside++;
				continue;
			}
			found.inside++;
			if (off) found.subject++;
		}
	return found;
}

test("the home screen's maskable icons are opaque, #f5efe6 outside the central 80% circle, with a subject inside [FOX-140 AC2]", async () => {
	const maskable = icons.filter(
		(i) => i.purposes.includes("maskable") && !isSplash(i),
	);
	assert.ok(maskable.length > 0, "the manifest lists a maskable icon");
	for (const { url, png } of maskable) {
		const at = url.pathname;
		const found = await inspect(png);
		assert.equal(found.transparent, 0, `${at}: pixels not opaque`);
		assert.equal(
			found.strayOutside,
			0,
			`${at}: pixels outside the circle that are not the background`,
		);
		const share = found.subject / found.inside;
		assert.ok(
			share >= MIN_SUBJECT_SHARE,
			`${at}: the subject is ${(share * 100).toFixed(1)}% of the circle`,
		);
	}
});

test("the /admin page has a square PNG favicon, versioned like the icons (FOX-140)", async () => {
	const links = await page.locator('link[rel="icon"]').evaluateAll((ls) =>
		(ls as HTMLLinkElement[]).map((l) => ({
			url: l.href,
			sizes: l.sizes[0],
		})),
	);
	assert.equal(links.length, 1, "the page has one favicon");
	const [{ url, sizes }] = links;
	assert.match(new URL(url).pathname, /^\/admin\/assets\/icons-4\/[^/]+$/);
	const res = await fetch(url, { headers: await ownerHeaders() });
	assert.equal(res.status, 200, url);
	assert.equal(res.headers.get("content-type"), "image/png");
	const png = Buffer.from(await res.arrayBuffer());
	assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, sizes);
});
