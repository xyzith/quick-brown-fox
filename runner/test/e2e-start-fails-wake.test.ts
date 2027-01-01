/**
 * FOX-370: a ticket session waits for its test job, and claude cannot be
 * opened when the runner wakes it with the result. The session is on NOVA;
 * Rho alone takes e2e jobs and comes online once the session waits.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import { finishRunner, finishSetup } from "./fixtures/finish-world.ts";
import { turnOver } from "./fixtures/idle-close.ts";
import { sessionInitLine } from "./fixtures/reassign.ts";
import {
	receivedBy,
	receivedCount,
	receivedStays,
	stoppedCleanup,
	stoppedWorld,
	tellSession,
} from "./fixtures/session-stopped.ts";
import {
	breakableRunner,
	claudeBreaker,
	firstStartFailed,
	noMark,
	openedOn,
	startTries,
} from "./fixtures/start-fails.ts";
import {
	CONTINUE,
	E2E_FILE,
	testUntilYield,
	waitingTestOf,
	type YieldWorld,
	yieldSuite,
} from "./fixtures/test-yield.ts";
import { putFile } from "./fixtures/util.ts";

const YIELD_MS = 1_000;

before(() => finishSetup("fox-e2e-start-fails-wake-", { web: true }));
afterEach(stoppedCleanup);
after(closeBrowser);

/** A fake e2e suite that passes at once. */
async function seed(work: string) {
	const files = {
		"slow.txt": "0\n",
		"fail.txt": "0\n",
		[E2E_FILE]: "\n",
		".fox/test-e2e": yieldSuite("/dev/null", "e2e"),
	};
	for (const [f, body] of Object.entries(files))
		await putFile(join(work, f), body);
}

/** The session waited for its job, which has ended; the wake could not open claude. */
async function wakeFailed(title: string, startRetryMs: number) {
	const w = Object.assign(
		await stoppedWorld(1, {
			seed,
			hub: { testYieldMs: YIELD_MS },
		}),
		{ marker: "/dev/null", yieldMs: YIELD_MS },
	) as YieldWorld;
	w.relay.setCaps("nova", { "test-e2e": false });
	const b = await claudeBreaker(w);
	await breakableRunner(w, b, startRetryMs, {
		testWaitMs: 10_000,
		testWakeMs: 200,
	});
	const { d, page, id, sid } = await openedOn(w, title);
	const { foxEnv } = await sessionInitLine(w, "nova", sid);
	await testUntilYield(w, { id, env: foxEnv });
	const job = waitingTestOf(w, id)?.job;
	assert.ok(job, "the session waits for its test job");
	// Its claude is closed once a turn ends.
	await tellSession(d, sid, "waiting for the tests");
	await turnOver(w, d, sid);
	await b.breakIt();
	await finishRunner(w, "rho");
	await firstStartFailed(w, sid, b);
	assert.equal((await receivedBy(w, sid)).length, 2, "nothing sent yet");
	return { w, b, d, page, id, sid, job };
}

describe("a test result whose session's claude cannot be opened (FOX-370)", () => {
	test("the wake with the result fails, claude opens by the next try: that job's result arrives once and nothing is marked [FOX-370 AC4]", async () => {
		const t = await wakeFailed("tests done, claude back", 4_000);
		const { w, b, d, page, sid, job } = t;
		await b.repair();
		await receivedCount(w, sid, 3);
		await turnOver(w, d, sid);
		await receivedStays(w, sid, 3, "the result only once");
		const text = (await receivedBy(w, sid))[2];
		for (const part of [job, "passed", CONTINUE])
			assert.ok(text.includes(part), `the message has "${part}": ${text}`);
		assert.equal(startTries(w, sid), 2, "one more try");
		await noMark(w, page, t);
	});
});
