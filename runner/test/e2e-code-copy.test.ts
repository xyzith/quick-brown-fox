/**
 * FOX-205: a click on a markdown code block (`pre.md-code`, in a chat's
 * assistant message and in a concept's text) copies its raw text and the
 * tab's <fox-toast> says 「Copied」 for about 2 seconds. Real mouse input and
 * the real clipboard of headless Chromium; one hub, runner (fake claude,
 * which echoes the prompt) and paired page for the file
 * (`fixtures/repo-world.ts`), loaded afresh before each test.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import type { Locator, Page } from "playwright";
import type { DeviceClient } from "../src/devtools/device.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	conceptAdd,
	conceptBody,
	conceptPress,
	conceptsTab,
	openConcept,
} from "./fixtures/concepts.ts";
import {
	type RepoWorld,
	repoAdded,
	repoDevice,
	repoPage,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { sleep } from "./fixtures/util.ts";

const STEP = 5_000;
const APP = { name: "demo-app", path: "work/demo-app" };
/** What the clipboard holds before the click under test. */
const BEFORE = "clipboard before the click";
const FIRST = "npm run first";
const SECOND = 'npm run second -- --name "a b"\n\n\techo <done> & exit';
const TEXT = `Two commands:\n\n\`\`\`sh\n${FIRST}\n\`\`\`\n\nthen\n\n\`\`\`bash\n${SECOND}\n\`\`\`\n\nend`;

let w: RepoWorld;
let page: Page;
let device: DeviceClient;

before(async () => {
	await repoSetup("fox-e2e-code-copy-", { web: true });
	w = await repoWorld({ clone: [APP.path] });
	await repoAdded(w, { ...APP, url: w.up });
	await repoRunner(w);
	device = await repoDevice(w);
	page = await repoPage(w);
});
after(async () => {
	await repoTeardown();
	await closeBrowser();
});
beforeEach(async () => {
	await page.unrouteAll({ behavior: "ignoreErrors" });
	await page.goto("about:blank");
	await page.goto("/admin#/chat");
	await page.locator("nav.tabs").waitFor({ state: "visible" });
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
		origin: w.http,
	});
	await page.evaluate((t) => navigator.clipboard.writeText(t), BEFORE);
	assert.equal(await clipboard(), BEFORE);
});

const clipboard = () => page.evaluate(() => navigator.clipboard.readText());

const chat = () => page.locator("fox-app main > fox-chat");
const chatToast = () => chat().locator("fox-toast");
const conceptsToast = () => conceptsTab(page).locator("fox-toast");

/** `toast` shows exactly `text`, in this tone. */
const shows = (toast: Locator, text: string, tone: "good" | "bad") =>
	toast
		.and(page.locator(`[tone="${tone}"]`))
		.getByText(text, { exact: true })
		.waitFor({ timeout: STEP });

/** A chat whose assistant message has `code` in a fenced block; the block. */
async function chatBlock(code: string) {
	const { sessionId } = await device.request<
		{ sessionId: string },
		"session.create"
	>("session.create", {
		cwd: join(w.home, APP.path),
		prompt: `\n\nRun this:\n\n\`\`\`sh\n${code}\n\`\`\`\n\nand look.`,
	});
	await page.evaluate((id) => {
		location.hash = `#/chat/${id}`;
	}, sessionId);
	const block = chat().locator(".msg.assistant pre.md-code");
	await block.waitFor({ timeout: 10_000 });
	return block;
}

/** The open detail of a new concept with two code blocks; the blocks. */
async function conceptBlocks(title: string) {
	await openConcept(page, await conceptAdd(w.http, title, TEXT));
	const blocks = conceptBody(page).locator("pre.md-code");
	await blocks.nth(1).waitFor({ timeout: STEP });
	assert.equal(await blocks.count(), 2);
	return blocks;
}

describe("a click on a code block copies it (FOX-205)", () => {
	test("chat: a click on a block of several lines, one wider than its box, copies all of its text without the fence and language, and the toast says Copied [FOX-205 AC1]", async () => {
		const code = `cd demo\n\n  deploy --flags ${"long_value_".repeat(60)}end\n\techo "**done** <b>"`;
		const block = await chatBlock(code);
		assert.ok(
			await block.evaluate((e) => e.scrollWidth > e.clientWidth),
			"a line is wider than the box",
		);
		await block.click();
		await shows(chatToast(), "Copied", "good");
		assert.equal(await clipboard(), code);
	});

	test("Concepts: a click on the second of two blocks, on its empty edge, copies only that one, and the toast says Copied [FOX-205 AC2]", async () => {
		const block = (await conceptBlocks("Two blocks")).nth(1);
		const b = await block.boundingBox();
		assert.ok(b);
		await block.click({ position: { x: b.width - 4, y: b.height - 4 } });
		await shows(conceptsToast(), "Copied", "good");
		assert.equal(await clipboard(), SECOND);
	});

	test("the Copied toast goes away by itself after about 2 seconds [FOX-205 AC3]", async () => {
		const block = (await conceptBlocks("Short toast")).first();
		// Timed in the page, so a slow test process does not count.
		const shownFor = conceptsToast().evaluate(
			(e) =>
				new Promise<number | string>((done) => {
					const start = performance.now();
					let from: number | undefined;
					// Inline: tsx adds a helper the page lacks to a named function.
					const timer = setInterval(() => {
						const now = performance.now();
						const text = e.shadowRoot?.querySelector(".text")?.textContent;
						const on = !(e as HTMLElement).hidden && text?.trim() === "Copied";
						if (on) from ??= now;
						if (on ? now - start < 10_000 : !from && now - start < 5_000)
							return;
						clearInterval(timer);
						if (on) done("Copied never went away");
						else done(from ? now - from : "Copied never showed");
					}, 20);
				}),
		);
		await block.click();
		const ms = await shownFor;
		assert.ok(
			typeof ms === "number" && ms >= 1_400 && ms <= 3_500,
			`shown for about 2 s: ${ms}`,
		);
		assert.equal(await conceptsToast().isVisible(), false);
	});

	test("with an error in the toast, a copy shows Copied, then the same error again [FOX-205 AC4]", async () => {
		const block = (await conceptBlocks("Error first")).first();
		const error = "made-up refusal";
		await page.route("**/admin/api/concepts/*/archive", (r) =>
			r.fulfill({ status: 409, json: { error } }),
		);
		await conceptPress(page, "Archive");
		await shows(conceptsToast(), error, "bad");
		await block.click();
		await shows(conceptsToast(), "Copied", "good");
		assert.equal(await clipboard(), FIRST);
		await shows(conceptsToast(), error, "bad");
	});

	test("dragging over text in a block selects it: nothing is copied, no toast, the selection stays; a plain click on the selected text then copies the block [FOX-205 AC5]", async () => {
		const code = "select_part_of_this_line\nsecond_line";
		const block = await chatBlock(code);
		/** The middle of the left edge of character `i`. */
		const at = (i: number) =>
			block.evaluate((e, n) => {
				const text = e.querySelector("code")?.firstChild;
				if (!text) throw new Error("no text in the block");
				const r = document.createRange();
				r.setStart(text, n);
				r.setEnd(text, n + 1);
				const b = r.getBoundingClientRect();
				return { x: b.left + 1, y: b.top + b.height / 2 };
			}, i);
		const selection = () => page.evaluate(() => String(getSelection()));
		await block.scrollIntoViewIfNeeded();
		const from = await at(7);
		const to = await at(14);
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		await page.mouse.move(to.x, to.y, { steps: 8 });
		assert.equal(await selection(), "part_of", "selected while dragging");
		await page.mouse.up();
		// Copied would show for 2 s: still there if it came at all.
		await sleep(700);
		assert.equal(await selection(), "part_of", "still selected after release");
		assert.equal(await chatToast().isVisible(), false, "no toast");
		assert.equal(await clipboard(), BEFORE, "nothing copied");

		const inside = await at(10);
		await page.mouse.click(inside.x, inside.y);
		await shows(chatToast(), "Copied", "good");
		assert.equal(await clipboard(), code);
	});

	test("the browser refuses the clipboard write: the toast says as an error that the copy failed, never Copied [FOX-205 AC6]", async () => {
		const block = (await conceptBlocks("Refused")).first();
		const cdp = await page.context().newCDPSession(page);
		const { targetInfo } = await cdp.send("Target.getTargetInfo");
		await cdp.send("Browser.setPermission", {
			permission: { name: "clipboard-write" },
			setting: "denied",
			origin: w.http,
			browserContextId: targetInfo.browserContextId,
		});
		assert.equal(
			await page.evaluate(() =>
				navigator.clipboard.writeText("x").then(
					() => "written",
					(e: Error) => e.name,
				),
			),
			"NotAllowedError",
			"the browser refuses a write",
		);
		await block.click();
		const text = conceptsToast().locator(".text");
		await text.filter({ hasText: /copy/i }).waitFor({ timeout: STEP });
		assert.equal(await conceptsToast().getAttribute("tone"), "bad");
		await sleep(300);
		assert.doesNotMatch((await text.textContent()) ?? "", /copied/i);
		assert.equal(await conceptsToast().isVisible(), true);
		assert.equal(await clipboard(), BEFORE);
	});
});
