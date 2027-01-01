/**
 * FOX-361: when the mascot sits, her shadow lies under her legs and tail, not
 * below them. Measured on the page, in px of her 560x800 picture.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page } from "playwright";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	atWork,
	herLogo,
	middleOf,
	noteShadow,
	type Shadow,
	shadowUntil,
} from "./fixtures/mascot.ts";
import { repoPage, repoSetup, repoTeardown } from "./fixtures/repo-world.ts";

before(() => repoSetup("fox-e2e-mascot-shadow-", { web: true }));
let page: Page | undefined;
afterEach(async () => {
	await page
		?.context()
		.close()
		.catch(() => {});
	page = undefined;
	await repoTeardown();
});
after(() => closeBrowser());

/**
 * Sitting and typing, by the way she faces: `random` is the constant
 * Math.random that has her do it first, the rest is where her body is in the
 * picture. `undersides`: the highest and the lowest underside of her lower
 * legs and knees; `from` and `to`: her tail and her knee, whichever is left.
 */
const SITTING = {
	right: { random: 0.9, undersides: [764, 770], from: 59, to: 420 },
	left: { random: 0.7, undersides: [776, 793], from: 121, to: 470 },
};
type Side = keyof typeof SITTING;

/** She comes and sits down, then stands up since her ticket is in review: the shadow of both. */
async function sitsAndStands(side: Side) {
	const { w, id } = await atWork();
	page = await repoPage(w);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.addInitScript(`Math.random = () => ${SITTING[side].random}`);
	await noteShadow(page);
	await page.evaluate('localStorage.setItem("fox.mascot", "hidden")');
	await page.reload();
	await page.locator("nav.tabs").waitFor({ state: "visible" });
	await herLogo(page).click();
	const sitting = (await shadowUntil(page, "sits")).at(-1) as Shadow;
	w.tickets.sessionOp(id, "s", "status", { status: "review" });
	w.relay.ticketChanged(id);
	const standing = (await shadowUntil(page, "stands")).at(-1) as Shadow;
	return { sitting, standing };
}

/** All that is wrong with the shadow under her, so that a failure tells all of it. */
function wrongUnder(side: Side, sitting: Shadow, standing: Shadow) {
	const { undersides, from, to } = SITTING[side];
	const { left, right, top, bottom } = sitting;
	const [middle, stands] = [middleOf(sitting), middleOf(standing)];
	const wrong: string[] = [];
	// 1 px of the picture is a third of one on the page.
	if (middle > stands - 1)
		wrong.push(
			`its middle, y=${middle.toFixed(1)}, is not higher than y=${stands.toFixed(1)} when she stands`,
		);
	for (const y of undersides)
		if (y < top || y > bottom)
			wrong.push(
				`her legs' underside, y=${y}, is not within ${top.toFixed(1)} to ${bottom.toFixed(1)}`,
			);
	for (const x of [from, to])
		if (x < left || x > right)
			wrong.push(
				`her tail or knee, x=${x}, is not within ${left.toFixed(1)} to ${right.toFixed(1)}`,
			);
	return wrong;
}

describe("the mascot's shadow when she sits (FOX-361)", () => {
	for (const [side, ac] of [
		["right", "AC1"],
		["left", "AC2"],
	] as const)
		test(`typing on the ground facing ${side}, her shadow lies under her legs and tail [FOX-361 ${ac}]`, async () => {
			const { sitting, standing } = await sitsAndStands(side);
			assert.deepEqual(wrongUnder(side, sitting, standing), []);
		});
});
