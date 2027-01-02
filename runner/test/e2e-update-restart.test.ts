/**
 * FOX-416 end to end: a runner told to pause and update restarts into the
 * hub's version and goes on by itself. World and words: fixtures/update-wait.ts.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	finishReady,
	finishSetup,
	finishTicket,
} from "./fixtures/finish-world.ts";
import { claudeInits } from "./fixtures/idle-close.ts";
import { autoStart, runningOn } from "./fixtures/reassign.ts";
import {
	behindWorld,
	deployNewer,
	goesOn,
	heldTicket,
	noHint,
	novaAutoStart,
	pauseAndUpdate,
	restartedInto,
	startNova,
	stopsForUpdate,
	updateCard,
	updateDevice,
	updateTeardown,
	waitsUnstarted,
} from "./fixtures/update-wait.ts";
import { waitFor } from "./fixtures/util.ts";

describe("after Pause and update the runner restarts and goes on (FOX-416)", () => {
	before(() => finishSetup("fox-e2e-update-restart-", { web: true }));
	afterEach(updateTeardown);
	after(closeBrowser);

	test("auto-start was on: once the ticket session has stopped, the runner moves to the hub's version and restarts; with no button pressed auto-start is on, the session is told to go on, and the card has no hint of an update [FOX-416 AC6]", async () => {
		const u = await behindWorld();
		const { w } = u;
		await startNova(u);
		const t = await heldTicket(u, await updateDevice(w), "in a turn");
		const { sha, d } = await deployNewer(u);
		const { card } = await updateCard(w);
		await pauseAndUpdate(u, d, card, [t]);
		const stop = await stopsForUpdate(u, d, t);
		await restartedInto(u, sha);

		await startNova(u);
		await novaAutoStart(w, true);
		await waitFor(
			() => w.relay.runnerCommit("nova") === sha,
			"NOVA reports the hub's version",
		);
		await goesOn(u, t.sid, stop);
		const inits = await claudeInits(w, "nova", t.sid);
		assert.equal(inits.at(-1)?.resumed, true, "the same session, resumed");
		assert.equal(finishTicket(w, t.id).status, "running");
		await noHint(card);
		await runningOn(w, await finishReady(w, "next"), "nova");
		assert.deepEqual(u.restarts, [sha], "no second restart");
	});

	test("auto-start was paused already: after the update and restart it is still paused and no new ticket starts, but the stopped session is told to go on [FOX-416 AC9]", async () => {
		const u = await behindWorld();
		const { w } = u;
		await startNova(u);
		const before = await updateDevice(w);
		const t = await heldTicket(u, before, "in a turn");
		await autoStart(w, before, "nova", false);
		const { sha, d } = await deployNewer(u);
		assert.equal(w.relay.runnerState("nova").autoStart, false);
		const { card } = await updateCard(w);
		await pauseAndUpdate(u, d, card, [t]);
		const stop = await stopsForUpdate(u, d, t);
		await restartedInto(u, sha);

		const next = await finishReady(w, "next");
		await startNova(u);
		await goesOn(u, t.sid, stop);
		await waitsUnstarted(w, next);
		assert.equal(w.relay.runnerState("nova").autoStart, false);
		// The pause alone held it.
		await waitFor(() => d.isOnline("nova"), "the device sees NOVA again");
		await autoStart(w, d, "nova", true);
		await runningOn(w, next, "nova");
	});
});
