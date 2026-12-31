/**
 * FOX-341: while nobody sees the mascot, nothing of her motion is drawn. The
 * page looks right either way, so only counting the WebGL draws tells.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page } from "playwright";
import { closeBrowser } from "./fixtures/browser.ts";
import { phonePage } from "./fixtures/half-open.ts";
import {
	repoDevice,
	repoPage,
	repoReady,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoUnsigned,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

before(() => repoSetup("fox-e2e-motion-unseen-", { web: true }));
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

/** Counts the page's WebGL draws in window.motionDraws. */
const COUNT_DRAWS = `window.motionDraws = 0;
for (const C of [WebGLRenderingContext, WebGL2RenderingContext])
	for (const name of ["drawElements", "drawArrays", "drawElementsInstanced", "drawArraysInstanced"]) {
		const draw = C.prototype[name];
		if (draw) C.prototype[name] = function (...args) {
			window.motionDraws++;
			return draw.apply(this, args);
		};
	}`;
/** The constant Math.random with which she sits down at work and types: she never rests for long. */
const SITS = "Math.random = () => 0.7";
const drawsSoFar = (p: Page) =>
	p.evaluate("window.motionDraws") as Promise<number>;

/** A world with one running ticket, so that she is at work. */
async function atWork() {
	const w = await repoWorld();
	const repo = { name: "other-repo", path: "work/other-repo" };
	repoUnsigned(w, repo);
	// No ticket starts by itself.
	await writeFile(
		join(w.paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	await repoRunner(w);
	const device = await repoDevice(w);
	await waitFor(() => device.isOnline("nova"), "the device sees nova");
	const id = await repoReady(w, "a lamp", repo.name);
	w.tickets.start(id, randomUUID(), "nova");
	return w;
}

/** `p` loaded anew at a desktop's size, counting draws, with her still hidden. */
async function counting(p: Page) {
	await p.addInitScript(COUNT_DRAWS);
	await p.addInitScript(SITS);
	await p.evaluate('localStorage.setItem("fox.mascot", "hidden")');
	await p.reload();
	await p.locator("nav.tabs").waitFor({ state: "visible" });
}

const herLogo = (p: Page) =>
	p.getByRole("button", { name: "Brom Fox", exact: true });

/** She keeps being drawn: once more, and then again and again. */
async function drawsOn(p: Page, when: string) {
	for (let i = 0; i < 4; i++) {
		const from = await drawsSoFar(p);
		await waitFor(
			async () => (await drawsSoFar(p)) > from,
			`she is drawn ${when}`,
			15_000,
		);
		await sleep(100);
	}
}
async function drawsNot(p: Page, when: string) {
	await sleep(300); // one under way ends
	const from = await drawsSoFar(p);
	await sleep(3000);
	assert.equal((await drawsSoFar(p)) - from, 0, `no draws ${when}`);
}

describe("the mascot unseen (FOX-341)", () => {
	test("hidden with the logo she is not drawn at all, and goes on once she is back [FOX-341 AC5]", async () => {
		const w = await atWork();
		page = await repoPage(w);
		await page.setViewportSize({ width: 1440, height: 900 });
		await counting(page);
		await herLogo(page).click();
		await drawsOn(page, "while she shows");
		await herLogo(page).click();
		await drawsNot(page, "while she is hidden");
		await herLogo(page).click();
		await drawsOn(page, "once she is back");
	});

	test("with the page in the background she is not drawn at all, and goes on once it is in front [FOX-341 AC5]", async () => {
		const w = await atWork();
		const o = await phonePage(w, w.http);
		await counting(o.page);
		await herLogo(o.page).click();
		await drawsOn(o.page, "in front");
		await o.phone.background(false);
		await drawsNot(o.page, "in the background");
		await o.phone.foreground();
		await drawsOn(o.page, "in front again");
	});
});
