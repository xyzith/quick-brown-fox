import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Locator, Page } from "playwright";
import { agentCard, agentShows, agentTab } from "./fixtures/agents.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import { busyOn, processAlive } from "./fixtures/cancel-cleanup.ts";
import { finishHolds, finishSetup } from "./fixtures/finish-world.ts";
import {
	heldOpenChat,
	leftoverCleanup,
	leftoverWorld,
	listShows,
	restartUnder,
} from "./fixtures/leftover.ts";
import { button } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

const ONE_BUSY = "preparing to shut down · 1 busy";
const SAFE = "safe to shut down";
const SHUTDOWN = /preparing to shut down(?: · \d+ busy)?|safe to shut down/;

before(() => finishSetup("fox-e2e-leftover-shutdown-", { web: true }));
afterEach(leftoverCleanup);
after(closeBrowser);

const shutdownSaid = async (card: Locator) =>
	((await card.textContent()) ?? "").match(SHUTDOWN)?.[0];

const markLoaded = (page: Page) =>
	page.evaluate(() => {
		document.documentElement.dataset.loaded = "once";
	});

const stillLoaded = (page: Page) =>
	page.evaluate(() => document.documentElement.dataset.loaded === "once");

describe("a claude from before a runner restart counts as busy (FOX-421)", () => {
	test("a chat still in its turn after the restart: Prepare to shut down says 1 busy, and safe to shut down without a reload once its claude ended [FOX-421 AC1] [FOX-421 AC2]", async () => {
		const { w, d, page, proc } = await leftoverWorld();
		const { sid, release } = await heldOpenChat(w, d);
		await busyOn(d, "nova", sid);
		await markLoaded(page);
		const pid = await restartUnder(w, proc, sid);
		await agentTab(page, "Chat");
		await listShows(page, sid, "Running");

		const card = await agentCard(page, "nova");
		await button(card, "Prepare to shut down").click({ timeout: 5_000 });
		await waitFor(
			() => shutdownSaid(card),
			"the card says how far the shutdown is",
			10_000,
		);
		assert.equal(await shutdownSaid(card), ONE_BUSY, "the runner's card");
		await finishHolds(
			async () => (await shutdownSaid(card)) === ONE_BUSY,
			"1 busy for as long as the claude runs",
			2_500,
		);
		assert.ok(processAlive(pid), "the claude is still in its turn");

		await release();
		await waitFor(() => !processAlive(pid), "the claude ended", 15_000);
		await agentShows(card, new RegExp(SAFE), "the card says safe", 10_000);
		assert.equal(await shutdownSaid(card), SAFE);
		assert.ok(await stillLoaded(page), "the page was never reloaded");
	});
});
