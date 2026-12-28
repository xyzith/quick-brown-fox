/**
 * FOX-280 end to end: on a phone (390px) the Daily tests tab stays inside the
 * screen whatever its records say. A long string with no space in it (a file
 * path) in a failed test's name, an output tail or the reason a run did not
 * start wraps inside its box and is shown whole. Each test its own
 * `repo-world.ts` hub with records seeded through its DailyStore, and a page
 * paired with NOVA in headless Chromium.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { DailyPart } from "@fox/shared";
import type { Locator, Page } from "playwright";
import { closeBrowser, launchBrowser } from "./fixtures/browser.ts";
import { rrTab } from "./fixtures/repo-runners.ts";
import {
	type RepoWorld,
	repoPage,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoUnsigned,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { button } from "./fixtures/tickets-ui.ts";

const PHONE = { width: 390, height: 800 };

/** A path of over 90 characters with no space or hyphen to break at. */
const longPath = (mark: string) => {
	const s = `/srv/${mark}/${"some_long_directory_name/".repeat(4)}a_test_file.ts`;
	assert.ok(s.length >= 90 && !/\s/.test(s), `${s.length} characters`);
	return s;
};

const passed: DailyPart = {
	pass: 5,
	fail: 0,
	skip: 0,
	ok: true,
	failed: [],
	tail: "",
};
const failing = (name: string, tail = "a short tail"): DailyPart => ({
	...passed,
	fail: 1,
	ok: false,
	failed: [name],
	tail,
});
/** A suite that never got going: no counts, the reason as its tail. */
const notRun = (tail: string): DailyPart => ({
	...passed,
	pass: 0,
	ok: false,
	tail,
});

/** A record of `repo`, as a runner would have sent it. */
const record = (w: RepoWorld, repo: string, unit: DailyPart, e2e: DailyPart) =>
	w.daily.add(
		{
			repo,
			commit: "ab".repeat(20),
			at: "2026-01-02T03:30:00.000Z",
			unit,
			e2e,
		},
		"nova",
	);

/** The Daily tests tab of a phone-sized page, once its records and both forms are shown. */
async function dailyTab(seed: (w: RepoWorld) => void): Promise<Page> {
	await launchBrowser();
	const w = await repoWorld();
	// Only listed repos' records are served (FOX-284).
	for (const name of ["fox", "other-repo"])
		repoUnsigned(w, { name, path: `work/${name}` });
	seed(w);
	await repoRunner(w);
	const page = await repoPage(w);
	page.setDefaultTimeout(10_000);
	await page.setViewportSize(PHONE);
	await rrTab(page, "Daily tests");
	await page.locator("fox-daily li.daily-row").first().waitFor();
	await page.locator("fox-weekly fox-form").waitFor();
	return page;
}

/** What scrolls sideways: the tab's pane or anything around it, up to the document. */
const sideScroll = (page: Page) =>
	page.locator("fox-daily").evaluate((pane) => {
		const bad: string[] = [];
		for (let e: Element | null = pane; e; e = e.parentElement)
			if (e.scrollWidth > e.clientWidth && e.clientWidth > 0)
				bad.push(
					`${e.localName} scrolls sideways: content ${e.scrollWidth}px > ${e.clientWidth}px`,
				);
		return bad;
	});

/** What keeps `long` in `box` (the block it is in) from being wrapped inside it and shown whole. */
async function notWrapped(box: Locator, long: string): Promise<string[]> {
	await box.scrollIntoViewIfNeeded();
	return box.evaluate((box, long) => {
		const texts = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
		let node = texts.nextNode();
		while (node && !node.nodeValue?.includes(long)) node = texts.nextNode();
		if (!node?.nodeValue) return [`the string is not in ${box.localName}`];
		const range = new Range();
		const from = node.nodeValue.indexOf(long);
		range.setStart(node, from);
		range.setEnd(node, from + long.length);
		const rects = [...range.getClientRects()].filter((r) => r.width > 0);
		const bad: string[] = [];
		const lines = new Set(rects.map((r) => Math.round(r.top))).size;
		if (lines < 2)
			bad.push(`the string takes ${lines} line(s), want 2 or more`);
		const b = box.getBoundingClientRect();
		const left = Math.min(...rects.map((r) => r.left));
		const right = Math.max(...rects.map((r) => r.right));
		if (left < b.left - 1 || right > b.right + 1)
			bad.push(
				`the string spans ${Math.round(left)} to ${Math.round(right)}px, its box ${Math.round(b.left)} to ${Math.round(b.right)}px`,
			);
		if (left < 0 || right > innerWidth)
			bad.push(
				`the string spans ${Math.round(left)} to ${Math.round(right)}px, the screen 0 to ${innerWidth}px`,
			);
		// Nothing from its box up to the tab scrolls or cuts it, either way.
		for (
			let e: Element | null = box;
			e && e.localName !== "fox-daily";
			e = e.parentElement
		) {
			if (e.scrollWidth > e.clientWidth && e.clientWidth > 0)
				bad.push(
					`${e.localName}.${e.className} content ${e.scrollWidth}px > ${e.clientWidth}px wide`,
				);
			if (
				e.scrollHeight > e.clientHeight + 1 &&
				getComputedStyle(e).overflowY !== "visible"
			)
				bad.push(
					`${e.localName}.${e.className} content ${e.scrollHeight}px > ${e.clientHeight}px high`,
				);
		}
		return bad;
	}, long);
}

/** What of `l` is outside the screen. */
async function offScreen(l: Locator, what: string): Promise<string[]> {
	await l.waitFor();
	const b = await l.boundingBox();
	assert.ok(b, `${what} has a box`);
	return b.x >= 0 &&
		b.y >= 0 &&
		b.x + b.width <= PHONE.width &&
		b.y + b.height <= PHONE.height
		? []
		: [
				`${what} spans ${Math.round(b.x)} to ${Math.round(b.x + b.width)}px across, ${Math.round(b.y)} to ${Math.round(b.y + b.height)}px down, the screen is ${PHONE.width}x${PHONE.height}`,
			];
}

const none = (bad: string[]) => assert.ok(!bad.length, bad.join("\n"));

before(() => repoSetup("fox-e2e-daily-long-", { web: true }));
afterEach(repoTeardown);
after(closeBrowser);

describe("390px, Daily tests with a long unbroken string in a record (FOX-280)", () => {
	test("in a failed test's name: nothing scrolls sideways, Save is on the screen, the name wraps in its box and is shown whole [FOX-280 AC1]", async () => {
		const long = longPath("name");
		const page = await dailyTab((w) =>
			record(w, "fox", passed, failing(`reads ${long}`)),
		);
		const name = page.locator(".daily-row .daily-failed li");
		await name.waitFor();
		none([
			...(await sideScroll(page)),
			...(await offScreen(
				button(page.locator("fox-daily > fox-form"), "Save"),
				"Save",
			)),
			...(await notWrapped(name, long)),
		]);
	});

	test("in an output tail, opened: nothing scrolls sideways, the string wraps in its box and is shown whole [FOX-280 AC2]", async () => {
		const long = longPath("tail");
		const page = await dailyTab((w) =>
			record(
				w,
				"fox",
				passed,
				failing("adds up", `not ok 1 - adds up\nat ${long}\n# fail 1`),
			),
		);
		const tail = page.locator(".daily-row .daily-tail");
		await tail.getByText("e2e output (tail)").click();
		const pre = tail.locator("pre");
		await pre.waitFor();
		none([...(await sideScroll(page)), ...(await notWrapped(pre, long))]);
	});

	test("in a failed test with no ticket and in why another repo did not run, both status lines opened: nothing scrolls sideways, both strings wrap in their boxes and are shown whole [FOX-280 AC3]", async () => {
		const name = longPath("name");
		const reason = longPath("reason");
		const page = await dailyTab((w) => {
			record(w, "fox", passed, failing(`reads ${name}`));
			const part = notRun(`worktree setup failed: ${reason} exited 1`);
			record(w, "other-repo", part, part);
		});
		const failed = page.locator(".daily-repo.failed");
		const skipped = page.locator(".daily-repo.not-run");
		for (const row of [failed, skipped]) await row.locator("summary").click();
		const item = failed.locator(".daily-untagged li");
		const why = skipped.locator("pre.daily-reason");
		await item.waitFor();
		await why.waitFor();
		none([
			...(await sideScroll(page)),
			...(await notWrapped(item, name)),
			...(await notWrapped(why, reason)),
		]);
	});
});
