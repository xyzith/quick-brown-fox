/**
 * FOX-265 end to end: the Android splash screen has an icon of its own. Chrome
 * uses maskable icons for both the home screen and the splash screen and only
 * their sizes tell them apart, so the manifest's icons are picked by Chrome's
 * rule and checked pixel by pixel in Chromium: 192 and 332 on #f5efe6 for the
 * home screen, 512 a transparent cutout for the splash screen. One hub with
 * the web build, no runner.
 */
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { after, before, test } from "node:test";
import type { Page } from "playwright";
import { ownerHeaders } from "./fixtures/access.ts";
import {
	checkHomeIcon,
	checkIconFile,
	isSplash,
	type ManifestIcon,
	MIN_SUBJECT,
	manifestIcons,
	measureCutout,
	percent,
} from "./fixtures/app-icons.ts";
import {
	buildWeb,
	closeBrowser,
	openAdmin,
	webDirs,
} from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";

const HOME_DP = 83;
const SPLASH_DP = 128;
const DENSITIES = [2.625, 3, 3.5, 4];
/** Smallest share of the splash icon that is transparent around the subject (71% was background before). */
const MIN_TRANSPARENT = 0.6;
/** Largest share of the splash icon's pixels that are see-through inside the subject: tiny gaps in the hair. */
const MAX_HOLES = 0.001;
/**
 * Diameter of the circle in the middle of the splash icon that is all face and
 * hair, of the width: the subject is smaller than on an "any" icon, and a
 * wider circle reaches over the top of its hair.
 */
const CENTRE = 0.3;
/**
 * Largest share of the splash icon's pixels, anywhere, that have the
 * background's own colour: a patch of it closed in by the hair. Not 0: where
 * the white of the ears and the eye blends into the hair, a few pixels happen
 * to have that colour (45 of app-any-512.png's, 0.02%).
 */
const MAX_NEW_ANYWHERE = 0.0005;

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

const maskable = () => icons.filter((i) => i.purposes.includes("maskable"));
const width = (icon: ManifestIcon) => Number.parseInt(icon.sizes, 10);

/** The manifest's splash icon; fails unless there is exactly one, maskable and 512. */
function splashIcon() {
	const found = icons.filter(isSplash);
	assert.equal(found.length, 1, "the manifest lists one splash icon");
	assert.ok(found[0].purposes.includes("maskable"), "it is maskable");
	assert.equal(found[0].sizes, "512x512");
	return found[0];
}

/** Chrome's choice for `dp` at `density`: the smallest maskable icon not under the ideal size. */
function pick(dp: number, density: number) {
	const ideal = Math.round(dp * density);
	const [best] = maskable()
		.filter((i) => width(i) >= ideal)
		.sort((a, b) => width(a) - width(b));
	assert.ok(best, `a maskable icon of at least ${ideal} px`);
	return best;
}

test("by Chrome's rule the home screen gets an icon on #f5efe6 and the splash screen gets the splash icon, at every density [FOX-265 AC1]", async () => {
	const homeIcons = new Set<ManifestIcon>();
	for (const density of DENSITIES) {
		const home = pick(HOME_DP, density);
		const at = `home screen at ${density}: ${home.url.pathname}`;
		assert.ok(!isSplash(home), `${at} is not the splash icon`);
		homeIcons.add(home);
		const splash = pick(SPLASH_DP, density);
		assert.ok(
			isSplash(splash),
			`splash screen at ${density}: ${splash.url.pathname} is the splash icon`,
		);
	}
	for (const icon of homeIcons) await checkHomeIcon(page, icon);
});

test("the splash icon is transparent around the subject, with nothing left of #f5efe6, the subject in the central 80% circle and the face and hair opaque [FOX-265 AC2]", async () => {
	const { url, png } = splashIcon();
	const at = url.pathname;
	const found = await measureCutout(page, png, "transparent", CENTRE);
	const pixels = png.readUInt32BE(16) * png.readUInt32BE(20);
	assert.deepEqual(found.corners, [0, 0, 0, 0], `${at}: corner alphas`);
	assert.equal(
		found.paintedOutside,
		0,
		`${at}: pixels outside the circle that are not transparent`,
	);
	assert.ok(
		found.background >= MIN_TRANSPARENT,
		`${at}: ${percent(found.background)} is transparent around the subject`,
	);
	assert.ok(
		found.subject >= MIN_SUBJECT,
		`${at}: the subject is ${percent(found.subject)} of the circle`,
	);
	// Residue is looked for on the outline, next to the transparent part, where
	// a cut leaves it. Not everywhere: the mascot's ears and eye are white,
	// which is close to #f5efe6 and belongs there.
	assert.equal(
		found.newOnEdge,
		0,
		`${at}: pixels near #f5efe6 on the subject's outline`,
	);
	assert.ok(
		found.newAnywhere <= MAX_NEW_ANYWHERE * pixels,
		`${at}: ${found.newAnywhere} pixels of #f5efe6`,
	);
	assert.equal(
		found.centreMissing,
		0,
		`${at}: pixels of the face and hair in the middle that are not opaque`,
	);
	assert.ok(
		found.holes <= MAX_HOLES * pixels,
		`${at}: ${found.holes} see-through pixels inside the subject`,
	);
});

test("the home screen's maskable icons are 192 and 332, opaque, #f5efe6 outside the central 80% circle, with the subject inside [FOX-265 AC3]", async () => {
	const home = maskable().filter((i) => !isSplash(i));
	assert.deepEqual(
		home.map(width).sort((a, b) => a - b),
		[192, 332],
		"the sizes of the maskable icons for the home screen",
	);
	for (const icon of home) await checkHomeIcon(page, icon);
});

test("every manifest icon is a PNG of its declared size under icons-4, and background_color is the page's background [FOX-265 AC4]", async () => {
	assert.ok(icons.length > 0, "the manifest lists icons");
	for (const icon of icons) checkIconFile(icon);
	// Both painted, since the page's colour is an oklch() and the manifest's is hex.
	const colours = await page.evaluate(async () => {
		const link = document.querySelector('link[rel="manifest"]');
		const manifest = await (await fetch((link as HTMLLinkElement).href)).json();
		return [
			manifest.background_color as string,
			getComputedStyle(document.body).backgroundColor,
		].map((colour) => {
			const ctx = new OffscreenCanvas(1, 1).getContext(
				"2d",
			) as OffscreenCanvasRenderingContext2D;
			ctx.fillStyle = colour;
			ctx.fillRect(0, 0, 1, 1);
			return [...ctx.getImageData(0, 0, 1, 1).data];
		});
	});
	const [declared, shown] = colours;
	assert.equal(shown[3], 255, "the page has a background of its own");
	assert.ok(
		declared.every((v, i) => Math.abs(v - shown[i]) <= 1),
		`background_color is ${declared}, the page's background is ${shown}`,
	);
});
