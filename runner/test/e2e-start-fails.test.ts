/**
 * FOX-370: claude cannot be opened when the runner goes on with a ticket
 * session by itself: one more try, then the FOX-357 marks with the reason.
 */
import assert from "node:assert/strict";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { RESUME_TEXT } from "../src/quota.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import { finishRunnerProcess, finishSetup } from "./fixtures/finish-world.ts";
import { killRunner, turnOver } from "./fixtures/idle-close.ts";
import {
	ENDLESS_TURN,
	inEndlessTurn,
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
	markedForGood,
	noMark,
	openedOn,
	startTries,
} from "./fixtures/start-fails.ts";

/** The wait before the one more try: soon, or long enough to repair claude in it. */
const SOON = 1_000;
const REPAIRABLE = 4_000;

before(() => finishSetup("fox-e2e-start-fails-", { web: true }));
afterEach(stoppedCleanup);
after(closeBrowser);

async function opened(title: string, startRetryMs: number) {
	const w = await stoppedWorld();
	const b = await claudeBreaker(w);
	await breakableRunner(w, b, startRetryMs);
	return { w, b, ...(await openedOn(w, title)) };
}

/** The session hits the limit, which resets in a few seconds; claude does not open by then. */
async function limitHit(t: Awaited<ReturnType<typeof opened>>) {
	const { w, b, d, sid } = t;
	await b.breakIt();
	await tellSession(d, sid, "REJECT 4");
	await receivedCount(w, sid, 2);
	await firstStartFailed(w, sid, b);
	assert.equal((await receivedBy(w, sid)).length, 2, "nothing sent yet");
}

describe("an automatic message whose claude cannot be opened (FOX-370)", () => {
	test("the resume after the quota reset fails, claude opens by the next try: the resume message arrives once and nothing is marked [FOX-370 AC2]", async () => {
		const t = await opened("limit, claude back", REPAIRABLE);
		const { w, b, d, page, sid } = t;
		await limitHit(t);
		await b.repair();
		await receivedCount(w, sid, 3);
		await turnOver(w, d, sid);
		await receivedStays(w, sid, 3, "the resume message only once");
		assert.equal((await receivedBy(w, sid))[2], RESUME_TEXT);
		assert.equal(startTries(w, sid), 2, "one more try");
		await noMark(w, page, t);
	});

	test("the settings file is replaced during a turn and the new sandbox fails twice: the red marks with the reason [FOX-370 AC5]", async () => {
		const t = await opened("settings replaced", SOON);
		const { w, b, d, page, sid } = t;
		await tellSession(d, sid, ENDLESS_TURN);
		await inEndlessTurn(w, sid);
		const from = Date.now();
		await b.breakIt();
		assert.equal(startTries(w, sid), 0, "the turn goes on");
		const settings = join(b.dir, "settings.json");
		await writeFile(`${settings}.new`, "{}\n", { mode: 0o600 });
		await rename(`${settings}.new`, settings);
		await firstStartFailed(w, sid, b);
		await markedForGood(w, page, { ...t, from }, b);
	});

	test("cut off by a runner restart and the resume after it fails twice: the red marks with the reason [FOX-370 AC6]", async () => {
		const w = await stoppedWorld();
		const b = await claudeBreaker(w);
		const proc = await finishRunnerProcess(w, "nova");
		const t = await openedOn(w, "cut off by the restart");
		await tellSession(t.d, t.sid, ENDLESS_TURN);
		await inEndlessTurn(w, t.sid);
		const from = Date.now();
		await killRunner(w, "nova", proc);
		await b.breakIt();
		await breakableRunner(w, b, SOON);
		await firstStartFailed(w, t.sid, b);
		await markedForGood(w, t.page, { ...t, from }, b);
	});
});
