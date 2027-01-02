/**
 * FOX-416 end to end: Pause and update on the card of a runner behind the
 * hub, up to its restart (that and after it: e2e-update-restart.test.ts).
 * World and words: fixtures/update-wait.ts.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	finishHolds,
	finishReady,
	finishRunner,
	finishSetup,
	finishTicket,
} from "./fixtures/finish-world.ts";
import {
	runningOn,
	sessionIdle,
	sessionInitLine,
} from "./fixtures/reassign.ts";
import {
	E2E_FILE,
	suiteRuns,
	YIELD_E2E,
	type YieldWorld,
	yieldCli,
	yieldSuite,
} from "./fixtures/test-yield.ts";
import {
	behindWorld,
	DIRTY,
	deployNewer,
	dirtyApp,
	FAILED,
	goesOn,
	gotOnly,
	heldChat,
	heldTicket,
	hintShows,
	novaAutoStart,
	PAUSING,
	pauseAndUpdate,
	pressOn,
	RESUME_AUTO,
	ranToItsEnd,
	startNova,
	stopsForUpdate,
	updateCard,
	updateDevice,
	updateTeardown,
	WAITING,
	waitsUnstarted,
} from "./fixtures/update-wait.ts";
import { git, putFile } from "./fixtures/util.ts";

describe("Pause and update (FOX-416)", () => {
	before(() => finishSetup("fox-e2e-update-pause-", { web: true }));
	afterEach(updateTeardown);
	after(closeBrowser);

	test("a ticket session and a plain chat are both in a turn: pressing Pause and update sends one stop message about the runner's update to the ticket session only, cuts neither turn off and leaves the ticket running; the card says Pausing to update with the busy count [FOX-416 AC4]", async () => {
		const u = await behindWorld();
		const { w } = u;
		await startNova(u);
		const before = await updateDevice(w);
		const t = await heldTicket(u, before, "in a turn");
		const chat = await heldChat(u, before);
		const { d } = await deployNewer(u);
		const { card } = await updateCard(w);

		await pauseAndUpdate(u, d, card, [t, chat]);
		await stopsForUpdate(u, d, t);
		await gotOnly(u, t.sid, 1, "one stop message only");
		assert.equal(finishTicket(w, t.id).status, "running");
		// The chat's turn is all that is left.
		await hintShows(card, /Pausing to update\s*·\s*1 busy/i);

		await chat.release();
		await ranToItsEnd(u, chat.sid);
		await gotOnly(u, chat.sid, 0, "nothing sent to the plain chat", 1_000);
		assert.equal(finishTicket(w, t.id).status, "running");
	});

	test("two runners take tickets and test jobs: once the first in the order is pausing to update, a new ticket and a new test job both go to the second [FOX-416 AC5]", async () => {
		let marker = "";
		const u = await behindWorld({
			seed: async (work) => {
				marker = join(work, "../marker.log");
				for (const [f, body] of Object.entries({
					"slow.txt": "0\n",
					"fail.txt": "0\n",
					[E2E_FILE]: "\n",
				}))
					await writeFile(join(work, f), body);
				for (const kind of ["unit", "e2e"])
					await putFile(
						join(work, `.fox/test-${kind}`),
						yieldSuite(marker, kind),
						0o755,
					);
			},
		});
		const { w } = u;
		// Rho alone first, so the session that asks for test jobs is there.
		await finishRunner(w, "rho");
		const asks = await runningOn(w, await finishReady(w, "asks"), "rho");
		await sessionIdle(w, "rho", asks);
		const env = (await sessionInitLine(w, "rho", asks)).foxEnv;
		const ran = () => suiteRuns({ marker } as YieldWorld);
		/** Runs one e2e job; the runner it ran on. */
		const ranOn = async () => {
			const had = (await ran()).length;
			const out = await yieldCli(env, YIELD_E2E, 90_000);
			assert.equal(out.res?.pass, 1, `a finished run: ${out.text}`);
			const pwd = (await ran())[had]?.pwd ?? "";
			return (["nova", "rho"] as const).find((r) =>
				[w.homes[r], w.paths[r].stateDir].some((p) =>
					pwd.startsWith(join(p, "/")),
				),
			);
		};
		await startNova(u);
		// The first in the order: it takes the ticket and the job.
		const t = await heldTicket(u, await updateDevice(w), "in a turn");
		assert.equal(await ranOn(), "nova", "the first in the order");
		const { d } = await deployNewer(u);
		const { card } = await updateCard(w);

		await pauseAndUpdate(u, d, card, [t]);
		await runningOn(w, await finishReady(w, "next"), "rho");
		assert.equal(await ranOn(), "rho", "the first one is pausing");
		await hintShows(card, PAUSING);
		assert.equal(w.relay.runnerState("nova").online, true);
	});

	test("one ticket session has stopped and the runner still waits for other work: pressing Resume auto-start has it take tickets again and the session go on, and the card is back to Update waiting [FOX-416 AC7]", async () => {
		const u = await behindWorld();
		const { w } = u;
		await startNova(u);
		const before = await updateDevice(w);
		const t = await heldTicket(u, before, "in a turn");
		const chat = await heldChat(u, before);
		const { d } = await deployNewer(u);
		const { card } = await updateCard(w);
		await pauseAndUpdate(u, d, card, [t, chat]);
		const stop = await stopsForUpdate(u, d, t);
		const next = await finishReady(w, "next");
		await waitsUnstarted(w, next, 1_500);
		await gotOnly(u, t.sid, 1, "it waits", 500);

		await pressOn(card, RESUME_AUTO);
		await novaAutoStart(w, true);
		await goesOn(u, t.sid, stop);
		await runningOn(w, next, "nova");
		await hintShows(card, WAITING, PAUSING);
		assert.deepEqual(u.restarts, [], "the chat's turn still runs");
	});

	test("the checkout has an uncommitted edit: once the ticket session has stopped and the update is refused, auto-start is on again, the session goes on, and the card says Update failed and why [FOX-416 AC8]", async () => {
		const u = await behindWorld();
		const { w } = u;
		await dirtyApp(u);
		await startNova(u);
		const t = await heldTicket(u, await updateDevice(w), "in a turn");
		const { d } = await deployNewer(u);
		const { card } = await updateCard(w);
		await pauseAndUpdate(u, d, card, [t]);
		assert.equal(w.relay.runnerState("nova").autoStart, false);

		const stop = await stopsForUpdate(u, d, t);
		await novaAutoStart(w, true);
		await goesOn(u, t.sid, stop);
		await hintShows(card, FAILED, PAUSING);
		await hintShows(card, DIRTY);
		await runningOn(w, await finishReady(w, "next"), "nova");
		await finishHolds(() => u.restarts.length === 0, "no restart");
		assert.equal(git(u.app, "rev-parse", "HEAD"), u.old, "not moved");
	});
});
