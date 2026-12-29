/**
 * FOX-204 end to end: a ready ticket held only by the 5-hour estimate keeps
 * its account from lower-priority tickets, while its booking and the use
 * alone stay under the threshold (the default 80%). Every total is set to
 * $100, so $1 is 1%; NOVA always has a free place.
 */

import assert from "node:assert/strict";
import { afterEach, before, describe, test } from "node:test";
import { sameAccountAs, startBlock } from "@fox/shared";
import {
	type GateAgent,
	gateAccount,
	gateRunner,
	gateRunsOn,
} from "./fixtures/agent-gates.ts";
import {
	bookedReady,
	bookingSpend,
	bookingUse,
	totalSet,
} from "./fixtures/booking.ts";
import {
	type FinishWorld,
	finishHolds,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { handInFrom, runningOn } from "./fixtures/reassign.ts";

const A = gateAccount("1");
const LIMIT = 3;

/** Why `id` by itself may not start with `agent` now (undefined = it may). */
function blockOf(w: FinishWorld, id: number, agent: GateAgent) {
	const state = (r: string, a?: string) => w.relay.schedulingState(r, a);
	return startBlock(
		"nova",
		state("nova", agent.id).quota,
		LIMIT,
		w.tickets.list(),
		Date.now(),
		finishTicket(w, id),
		sameAccountAs(state, "nova", agent.id),
	);
}

/** `id` waits for the estimate alone, which has these numbers (in %). */
function heldByEstimate(
	w: FinishWorld,
	id: number,
	agent: GateAgent,
	want: { use: number; reserved: number; needed: number },
) {
	assert.equal(finishTicket(w, id).status, "ready", `ticket ${id} waits`);
	const b = blockOf(w, id, agent);
	assert.ok(b?.kind === "estimate", `held by the estimate, not ${b?.kind}`);
	const pct = (x: number) => Math.round(x * 100);
	assert.deepEqual(
		{
			use: pct(b.utilization),
			reserved: pct(b.reserved),
			needed: pct(b.needed),
			threshold: pct(b.threshold),
		},
		{ ...want, threshold: 80 },
	);
}

/** `id` fits its account and the machine has room, yet it does not start. */
async function heldBack(w: FinishWorld, id: number, agent: GateAgent) {
	await finishHolds(
		() => finishTicket(w, id).status === "ready",
		`ticket ${id} does not start by itself`,
		2000,
	);
	assert.equal(blockOf(w, id, agent), undefined, `ticket ${id} itself fits`);
}

/**
 * Account A at 30%, a running ticket that still reserves 35%,
 * and a high-priority ticket booked at 30% waiting for the estimate.
 */
async function bigWaits() {
	const w = await finishWorld({ order: ["nova", "rho"] });
	w.relay.setLimits({ nova: LIMIT });
	const { d, agents } = await gateRunner(w, "nova", [A]);
	const [a] = agents;
	await totalSet(w, "nova", a.id, 100);
	const running = await bookedReady(w, d, "Running", 40);
	const sid = await gateRunsOn(w, running, "nova", a);
	await bookingSpend(w, d, running, sid, 5);
	await bookingUse(d, "nova", a.id, 0.3);
	const bigId = await bookedReady(w, d, "Big", 30, "high");
	await finishHolds(
		() => finishTicket(w, bigId).status === "ready",
		"the big ticket waits",
	);
	heldByEstimate(w, bigId, a, { use: 30, reserved: 35, needed: 30 });
	return { w, d, a, running, sid, big: bigId };
}

/** When ticket `id` went to running, as the hub noted it. */
const startedAt = (w: FinishWorld, id: number) =>
	w.tickets.events(id).find((e) => e.text === "ready → running")?.at ?? "";

before(() => finishSetup("fox-e2e-reserve-account-"));
afterEach(async () => {
	await finishTeardown();
});

describe("a big ticket waiting for the estimate keeps its account (FOX-204)", () => {
	test("the running ticket is handed in: the big ticket starts first, then the small one [FOX-204 AC2]", async () => {
		const { w, d, a, running, sid, big } = await bigWaits();
		const small = await bookedReady(w, d, "Small", 5);
		await heldBack(w, small, a);
		await handInFrom(w, "nova", sid);
		assert.equal(finishTicket(w, running).status, "review");
		await runningOn(w, big, "nova");
		await runningOn(w, small, "nova");
		const [first, second] = [startedAt(w, big), startedAt(w, small)];
		assert.ok(first && first < second, `big at ${first}, small at ${second}`);
	});

	test("the running ticket's use grows until the big ticket cannot start before the reset: the small one, held until then, starts by itself [FOX-204 AC3]", async () => {
		const { w, d, a, running, sid, big } = await bigWaits();
		const small = await bookedReady(w, d, "Small", 5);
		await heldBack(w, small, a);
		// 55 + 35 + 5 holds the small one too, until the running one has spent 30.
		await bookingUse(d, "nova", a.id, 0.55);
		await bookingSpend(w, d, running, sid, 30);
		await runningOn(w, small, "nova");
		assert.equal(finishTicket(w, big).status, "ready");
	});
});
