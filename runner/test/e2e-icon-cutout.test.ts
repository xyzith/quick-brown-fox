/**
 * FOX-222 end to end: the installed app's icons without their dark background.
 * The icons the manifest lists are downloaded as the owner and checked pixel
 * by pixel in Chromium: "any" is a transparent cutout, "maskable" is the same
 * subject on #f5efe6, but for the splash screen's 512 one (FOX-265,
 * e2e-splash-icon.test.ts). One hub with the web build, no runner.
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

const SIZES = ["192x192", "512x512"];
/**
 * Largest share of dark pixels on the subject's outline. An outline still
 * blended with the old background has over 25%; a clean one may keep a few
 * where two strands of hair meet.
 */
const MAX_DARK_EDGE = 0.02;
/** Smallest share of an "any" icon that is transparent around the subject (39% was background before). */
const MIN_TRANSPARENT = 0.35;
/** Largest share of an "any" icon's pixels that are see-through inside the subject: tiny gaps in the hair. */
const MAX_HOLES = 0.001;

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

/** The manifest's icons for `purpose`; fails unless both sizes are there. */
function iconsFor(purpose: string) {
	const found = icons.filter((i) => i.purposes.includes(purpose));
	for (const size of SIZES)
		assert.ok(
			found.some((i) => i.sizes === size),
			`the manifest lists a ${purpose} icon of ${size}`,
		);
	return found;
}

test("every manifest icon is a PNG of its declared size under icons-4, with 192 and 512 for any and maskable [FOX-222 AC1]", () => {
	iconsFor("any");
	iconsFor("maskable");
	for (const icon of icons) checkIconFile(icon);
});

test("the home screen's maskable icons are opaque, #f5efe6 outside the central 80% circle, with the subject inside and nothing left of #141413 [FOX-222 AC2]", async () => {
	for (const icon of iconsFor("maskable")) {
		if (isSplash(icon)) continue;
		const at = icon.url.pathname;
		const found = await checkHomeIcon(page, icon);
		assert.equal(found.old, 0, `${at}: pixels near #141413`);
		assert.ok(
			found.darkEdge <= MAX_DARK_EDGE,
			`${at}: ${percent(found.darkEdge)} of the outline is dark`,
		);
	}
});

test("any icons are transparent around the subject, with nothing left of #141413 and the face and hair opaque [FOX-222 AC3]", async () => {
	for (const { url, png } of iconsFor("any")) {
		const at = url.pathname;
		const found = await measureCutout(page, png, "transparent");
		assert.deepEqual(found.corners, [0, 0, 0, 0], `${at}: corner alphas`);
		assert.ok(
			found.background >= MIN_TRANSPARENT,
			`${at}: ${percent(found.background)} is transparent around the subject`,
		);
		assert.equal(found.old, 0, `${at}: visible pixels near #141413`);
		assert.ok(
			found.darkEdge <= MAX_DARK_EDGE,
			`${at}: ${percent(found.darkEdge)} of the outline is dark`,
		);
		assert.equal(
			found.centreMissing,
			0,
			`${at}: pixels of the face and hair in the middle that are not opaque`,
		);
		assert.ok(
			found.holes <= MAX_HOLES * png.readUInt32BE(16) * png.readUInt32BE(20),
			`${at}: ${found.holes} see-through pixels inside the subject`,
		);
	}
});
