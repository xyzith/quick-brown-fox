import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page } from "playwright";
import { closeBrowser, launchBrowser } from "./fixtures/browser.ts";
import { rrSetup, rrTeardown } from "./fixtures/repo-runners.ts";
import { PageGate, UpdatesWorld } from "./fixtures/session-updates.ts";

const SHOWN = { timeout: 15_000 };

before(async () => {
	await rrSetup("fox-e2e-updates-", { web: true });
	await launchBrowser();
});
afterEach(rrTeardown);
after(closeBrowser);

const row = (page: Page, id: string) =>
	page.locator(`fox-session-list button.session[data-session="${id}"]`);

const shows = (page: Page, id: string, label: string) =>
	row(page, id)
		.locator(".sub > fox-tag:not(.on-runner)")
		.filter({ hasText: new RegExp(`^\\s*${label}\\s*$`) })
		.waitFor(SHOWN);

const markPage = (page: Page) => page.evaluate("window.foxSamePage = true");
const samePage = async (page: Page) =>
	assert.equal(
		await page.evaluate("window.foxSamePage"),
		true,
		"the page was not reloaded",
	);

describe("one session changes, one session is updated (FOX-406)", () => {
	test("a turn that begins and ends on one of two runners shows in the list, and neither runner gets session.list again [FOX-406 AC1]", async () => {
		const u = await UpdatesWorld.start("nova", "rho");
		const still = await u.newChat("nova", "the quiet chat");
		const id = await u.newChat("rho", "the busy chat");
		const page = await u.chatPage();
		await shows(page, still, "Idle");
		await shows(page, id, "Idle");
		const before = await u.settledReads();

		const turn = await u.holdTurn("rho", id);
		await shows(page, id, "Running");
		await turn.end();
		await shows(page, id, "Idle");

		assert.deepEqual(
			await u.readsAfterQuiet(),
			before,
			"session.list each runner has got, after the turn and before it",
		);
		await shows(page, still, "Idle");
	});

	test("a turn that ended while the page had no link to the hub shows once it is connected again, without a reload [FOX-406 AC4]", async () => {
		const u = await UpdatesWorld.start("nova");
		const id = await u.newChat("nova", "the chat that goes on");
		const page = await u.chatPage();
		const gate = await PageGate.on(page);
		await shows(page, id, "Idle");
		await markPage(page);

		const turn = await u.holdTurn("nova", id);
		await shows(page, id, "Running");
		await gate.down();
		await page
			.locator("fox-toast .text")
			.filter({ hasText: "Reconnecting…" })
			.waitFor(SHOWN);
		await turn.end();
		await shows(page, id, "Running");

		gate.up();
		await shows(page, id, "Idle");
		await samePage(page);
	});
});
