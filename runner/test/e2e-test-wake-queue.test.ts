/**
 * Several tickets on one runner gave up their slots for test jobs (FOX-161)
 * and every job ended: the waiting tickets are woken one by one, as the
 * runner's limit allows. A due ticket that has not been woken yet does not
 * hold the slot against the other due ones (they used to block each other,
 * so none ever woke). World: `runner/test/fixtures/test-yield.ts`.
 */

import assert from "node:assert/strict";
import { afterEach, before, describe, test } from "node:test";
import { blockOn } from "./fixtures/reassign.ts";
import {
	CONTINUE,
	testUntilYield,
	waitingTestOf,
	wakeUps,
	type YieldWorld,
	yieldRunner,
	yieldSession,
	yieldSetup,
	yieldTeardown,
	yieldWorld,
} from "./fixtures/test-yield.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

before(() => yieldSetup());
afterEach(yieldTeardown);

/** A ticket on Rho whose e2e job yielded (NOVA offline); returns its session and the job. */
async function yieldedOnRho(w: YieldWorld, title: string) {
	const s = await yieldSession(w, "rho", title);
	const { out } = await testUntilYield(w, s);
	assert.equal(out.code, 0, out.text);
	assert.equal(typeof out.res?.waitingTest, "string", out.text);
	return { ...s, job: String(out.res?.job) };
}

describe("waiting tickets whose test jobs all ended are woken one by one", () => {
	test("Rho's limit 1, two tickets yielded, NOVA runs both jobs: the first is woken, the second once the first leaves the slot", async () => {
		const w = await yieldWorld(500);
		await yieldRunner(w, "rho");
		const a = await yieldedOnRho(w, "wake queue first");
		const b = await yieldedOnRho(w, "wake queue second");
		await yieldRunner(w, "nova");
		await waitFor(
			() => w.tickets.get(a.id)?.tests.e2e && w.tickets.get(b.id)?.tests.e2e,
			"both jobs' runs recorded",
		);
		const [m] = await waitFor(
			async () => {
				const got = await wakeUps(w, "rho", a.sid, a.job);
				return got.length ? got : undefined;
			},
			"the first ticket's wake-up",
			30_000,
		);
		assert.ok(m.includes(CONTINUE), m);
		await waitFor(
			() => !waitingTestOf(w, a.id),
			"the first's waitingTest gone",
		);
		await sleep(800);
		assert.deepEqual(
			await wakeUps(w, "rho", b.sid, b.job),
			[],
			"the second waits while the first holds Rho's one slot",
		);
		blockOn(w, a.id, a.sid);
		await waitFor(
			async () => (await wakeUps(w, "rho", b.sid, b.job)).length === 1,
			"the second ticket's wake-up",
			30_000,
		);
		await waitFor(
			() => !waitingTestOf(w, b.id),
			"the second's waitingTest gone",
		);
	});
});
