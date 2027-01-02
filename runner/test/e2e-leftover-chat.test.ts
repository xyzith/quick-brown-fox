import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import { processAlive } from "./fixtures/cancel-cleanup.ts";
import { openChat } from "./fixtures/chat-time.ts";
import { finishSetup } from "./fixtures/finish-world.ts";
import { grokSend } from "./fixtures/grok.ts";
import { claudeInits, killClaudes, turnOver } from "./fixtures/idle-close.ts";
import {
	heldOpenChat,
	leftoverChat,
	leftoverCleanup,
	leftoverWorld,
	listShows,
	listState,
	restartUnder,
} from "./fixtures/leftover.ts";
import { receivedBy } from "./fixtures/session-stopped.ts";
import { waitFor } from "./fixtures/util.ts";

before(() => finishSetup("fox-e2e-leftover-chat-", { web: true }));
afterEach(leftoverCleanup);
after(closeBrowser);

/** An idle chat beside the running one turns Ended, so the list is the new runner's. */
async function restartedMidTurn(queued?: string) {
	const { w, d, page, proc } = await leftoverWorld();
	const idle = await leftoverChat(w, d, "hello");
	await turnOver(w, d, idle);
	const { sid, release } = await heldOpenChat(w, d);
	const pane = await openChat(page, sid);
	await listShows(page, idle, "Idle");
	await listShows(page, sid, "Running");
	if (queued) {
		await grokSend(page, queued);
		await pane
			.locator(".msg.user.pending button")
			.waitFor({ state: "visible", timeout: 5_000 });
	}
	await page.evaluate(() => {
		document.documentElement.dataset.loaded = "once";
	});
	const pid = await restartUnder(w, proc, sid);
	await listShows(page, idle, "Ended");
	assert.ok(processAlive(pid), "the claude is still in its turn");
	assert.equal(
		await listState(page, sid),
		"Running",
		"the list while the claude from before the restart runs",
	);
	return { w, page, pane, sid, pid, release };
}

describe("a chat whose claude outlives its runner (FOX-418)", () => {
	test("the claude ends its turn after the restart: Ended without a reload, and a message resumes it [FOX-418 AC2]", async () => {
		const { w, page, pane, sid, pid, release } = await restartedMidTurn();
		await release();
		await waitFor(() => !processAlive(pid), "the claude ended", 15_000);
		await listShows(page, sid, "Ended");
		await pane
			.locator(".msg.assistant")
			.filter({ hasText: "finished" })
			.waitFor({ state: "visible", timeout: 15_000 });
		await grokSend(page, "are you back");
		await pane
			.getByText("echo: are you back")
			.waitFor({ state: "visible", timeout: 15_000 });
		assert.equal((await receivedBy(w, sid)).at(-1), "are you back");
		assert.equal((await claudeInits(w, "nova", sid)).at(-1)?.resumed, true);
		assert.equal(
			await page.evaluate(() => document.documentElement.dataset.loaded),
			"once",
			"the page was never reloaded",
		);
	});

	test("the claude is killed after the restart with a message it never read: the message is back in the box (FOX-418)", async () => {
		const { w, page, pane, sid } = await restartedMidTurn("read me later");
		await killClaudes(w, "nova");
		await listShows(page, sid, "Ended");
		const box = pane.locator(".composer textarea");
		await waitFor(
			async () => (await box.inputValue()) === "read me later",
			"the unread message is back in the box",
			10_000,
		);
		assert.equal(await pane.locator(".msg.user.pending").count(), 0);
	});

	test("the claude reads a queued message after the restart, then ends: the message stays in the chat (FOX-418)", async () => {
		const { page, pane, sid, release } =
			await restartedMidTurn("read me later");
		await release();
		await listShows(page, sid, "Ended");
		await pane
			.getByText("echo: read me later")
			.waitFor({ state: "visible", timeout: 15_000 });
		assert.equal(await pane.locator(".msg.user.pending").count(), 0);
		assert.equal(await pane.locator(".composer textarea").inputValue(), "");
	});
});
