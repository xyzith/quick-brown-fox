/**
 * FOX-168 end to end: the built-in message a ticket session gets when the
 * test job it yielded on (FOX-161) is lost or done is English: no CJK
 * characters, and it still names the job, the kind, the result (or for a
 * lost job the `ticket test <kind>` to rerun) and `ticket test wait <job>`.
 * World: `runner/test/fixtures/test-yield.ts` (sessions on Rho, NOVA the only
 * e2e runner, started only when a test wants it).
 */

import assert from "node:assert/strict";
import { afterEach, before, test } from "node:test";
import {
	testUntilYield,
	wakeUps,
	type YieldWorld,
	yieldHubReboot,
	yieldRunner,
	yieldSession,
	yieldSetup,
	yieldTeardown,
	yieldWorld,
} from "./fixtures/test-yield.ts";
import { waitFor } from "./fixtures/util.ts";

before(() => yieldSetup());
afterEach(yieldTeardown);

/** Chinese, Japanese or Korean characters (and full-width forms). */
const CJK = /[　-鿿가-힯＀-￯]/;

/** A ticket on Rho whose e2e job yielded (NOVA offline); its session id and job. */
async function yielded(w: YieldWorld, title: string) {
	const s = await yieldSession(w, "rho", title);
	const { out } = await testUntilYield(w, s);
	assert.equal(out.code, 0, out.text);
	assert.equal(typeof out.res?.waitingTest, "string", out.text);
	return { sid: s.sid, job: String(out.res?.job) };
}

/** The session's one wake-up naming `job`. */
async function wokeWith(w: YieldWorld, sid: string, job: string) {
	const [m] = await waitFor(
		async () => {
			const got = await wakeUps(w, "rho", sid, job);
			return got.length ? got : undefined;
		},
		`the wake-up of ${sid} about ${job}`,
		30_000,
	);
	return m;
}

test("the job is done on NOVA: the wake-up is English (no CJK) and names the job, e2e, passed and ticket test wait JOB [FOX-168 AC1]", async () => {
	const w = await yieldWorld(500);
	await yieldRunner(w, "rho");
	const a = await yielded(w, "FOX-168 AC1 done");
	await yieldRunner(w, "nova");
	const m = await wokeWith(w, a.sid, a.job);
	assert.doesNotMatch(m, CJK, `no CJK: ${m}`);
	assert.ok(m.includes(a.job), `the job id: ${m}`);
	assert.match(m, /\be2e\b/, `the kind: ${m}`);
	assert.match(m, /passed/i, `the result: ${m}`);
	assert.ok(m.includes(`ticket test wait ${a.job}`), `the wait command: ${m}`);
});

test("the hub restarts and forgets the job: the wake-up is English (no CJK) and names the job, e2e and ticket test e2e to rerun [FOX-168 AC1]", async () => {
	const w = await yieldWorld(500);
	await yieldRunner(w, "rho");
	const a = await yielded(w, "FOX-168 AC1 lost");
	await yieldHubReboot(w);
	const m = await wokeWith(w, a.sid, a.job);
	assert.doesNotMatch(m, CJK, `no CJK: ${m}`);
	assert.ok(m.includes(a.job), `the job id: ${m}`);
	assert.ok(m.includes("ticket test e2e"), `the rerun command: ${m}`);
});
