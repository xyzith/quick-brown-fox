import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import { claudePid, processAlive } from "./fixtures/cancel-cleanup.ts";
import { finishSetup } from "./fixtures/finish-world.ts";
import {
	claudeInits,
	idleTicket,
	killClaudes,
	turnOver,
} from "./fixtures/idle-close.ts";
import {
	leftoverCleanup,
	leftoverWorld,
	listShows,
	restartUnder,
} from "./fixtures/leftover.ts";
import { autoStart } from "./fixtures/reassign.ts";
import {
	CHAT_MARK,
	ENDLESS_TURN,
	endingsText,
	failedWith,
	inEndlessTurn,
	receivedCount,
	receivedStays,
	showChats,
	statusOf,
	stopExplained,
	tellSession,
	ticketMarked,
} from "./fixtures/session-stopped.ts";
import { openTicket } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

before(() => finishSetup("fox-e2e-leftover-ticket-", { web: true }));
afterEach(leftoverCleanup);
after(closeBrowser);

async function endlessOverRestart(o: { paused?: boolean } = {}) {
	const { w, d, page, proc } = await leftoverWorld();
	const { id, sid } = await idleTicket(w, d, "outlives the runner");
	await tellSession(d, sid, ENDLESS_TURN);
	await inEndlessTurn(w, sid);
	if (o.paused) await autoStart(w, d, "nova", false);
	const pid = await restartUnder(w, proc, sid);
	assert.equal(w.relay.runnerState("nova").autoStart, !o.paused);
	await receivedStays(w, sid, 2, "nothing sent while the claude runs");
	assert.ok(processAlive(pid), "the claude is still in its turn");
	return { w, d, page, id, sid };
}

describe("a ticket session whose claude outlives its runner (FOX-418)", () => {
	test("the claude is killed before its turn ends: one message resumes it and it goes on [FOX-418 AC4]", async () => {
		const { w, d, id, sid } = await endlessOverRestart();
		await killClaudes(w, "nova");
		await receivedCount(w, sid, 3);
		await turnOver(w, d, sid);
		await receivedStays(w, sid, 3, "one resume message only");
		assert.equal((await claudeInits(w, "nova", sid)).at(-1)?.resumed, true);
		assert.equal(statusOf(w, id), "running");
	});

	test("the claude's turn ends in an error, and the resumed one too: continued once only [FOX-418 AC4]", async () => {
		const { w, d, page, proc } = await leftoverWorld();
		const { id, sid } = await idleTicket(w, d, "fails after the restart");
		const errors = ["the first failure", "the second failure"].map((e) =>
			failedWith(`API Error: 500 ${e}`),
		);
		await tellSession(d, sid, `SLEEP 3000\n${endingsText(...errors)}`);
		await receivedCount(w, sid, 2);
		const pid = await claudePid(w, "nova", sid);
		process.kill(-pid, "SIGSTOP");
		await restartUnder(w, proc, sid);
		await receivedStays(w, sid, 2, "nothing sent while the claude lives");
		process.kill(-pid, "SIGCONT");
		await waitFor(() => !processAlive(pid), "the claude ended", 15_000);
		await receivedCount(w, sid, 3);
		await showChats(page);
		await listShows(page, sid, CHAT_MARK);
		await receivedStays(w, sid, 3, "one message only");
		assert.equal(statusOf(w, id), "running");
	});

	test("auto-start is paused when the claude is killed: not resumed, marked in the list, the reason on the ticket [FOX-418 AC5]", async () => {
		const { w, page, id, sid } = await endlessOverRestart({ paused: true });
		const from = Date.now();
		await killClaudes(w, "nova");
		await showChats(page);
		await listShows(page, sid, CHAT_MARK);
		const meta = join(w.paths.nova.stateDir, "sessions", sid, "meta.json");
		const { stopped } = JSON.parse(await readFile(meta, "utf8"));
		assert.ok(stopped?.reason, "the stop has a reason");
		await openTicket(page, id);
		await ticketMarked(page, id);
		await stopExplained(page, sid, stopped.reason, from, Date.now());
		await receivedStays(w, sid, 2, "not resumed");
		assert.equal(statusOf(w, id), "running");
	});
});
