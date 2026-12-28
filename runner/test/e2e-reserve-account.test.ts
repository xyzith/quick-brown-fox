/**
 * FOX-204 end to end: a ready ticket held only by the 5-hour estimate keeps
 * its account from lower-priority tickets, while its booking and the use
 * alone stay under the threshold (the default 80%). Every total is set to
 * $100, so $1 is 1%; NOVA always has a free place.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { type Priority, sameAccountAs, startBlock } from "@fox/shared";
import {
	type GateAgent,
	gateAccount,
	gateOrder,
	gateRunner,
	gateRunsOn,
} from "./fixtures/agent-gates.ts";
import { agentShows } from "./fixtures/agents.ts";
import {
	bookedReady,
	bookingPage,
	bookingPagesClose,
	bookingSpend,
	bookingUse,
	totalSet,
} from "./fixtures/booking.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishHolds,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { handInFrom, runningOn } from "./fixtures/reassign.ts";
import { button, openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";

const A = gateAccount("1");
const B = gateAccount("2");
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
 * AC1's state: account A at 30%, a running ticket that still reserves 35%,
 * and a ticket of priority `big` booked at 30% waiting for the estimate.
 * `accounts`: NOVA's agents, A's first; the others' accounts are at 60%.
 */
async function bigWaits(big: Priority = "high", accounts = [A]) {
	const w = await finishWorld({ order: ["nova", "rho"] });
	w.relay.setLimits({ nova: LIMIT });
	const { d, agents } = await gateRunner(w, "nova", accounts);
	for (const { id } of agents) await totalSet(w, "nova", id, 100);
	for (const { id } of agents.slice(1)) await bookingUse(d, "nova", id, 0.6);
	const [a] = agents;
	const running = await bookedReady(w, d, "Running", 40);
	const sid = await gateRunsOn(w, running, "nova", a);
	await bookingSpend(w, d, running, sid, 5);
	await bookingUse(d, "nova", a.id, 0.3);
	const bigId = await bookedReady(w, d, "Big", 30, big);
	await finishHolds(
		() => finishTicket(w, bigId).status === "ready",
		"the big ticket waits",
	);
	heldByEstimate(w, bigId, a, { use: 30, reserved: 35, needed: 30 });
	return { w, d, agents, a, running, sid, big: bigId };
}

/** When ticket `id` went to running, as the hub noted it. */
const startedAt = (w: FinishWorld, id: number) =>
	w.tickets.events(id).find((e) => e.text === "ready → running")?.at ?? "";

before(() => finishSetup("fox-e2e-reserve-account-", { web: true }));
afterEach(async () => {
	await bookingPagesClose();
	await finishTeardown();
});
after(() => closeBrowser());

describe("a big ticket waiting for the estimate keeps its account (FOX-204)", () => {
	test("30 + 35 + 30 holds a high ticket, 30 + 30 would fit: a medium one booked 5% does not start by itself [FOX-204 AC1]", async () => {
		const { w, d, a, big } = await bigWaits();
		const small = await bookedReady(w, d, "Small", 5);
		await heldBack(w, small, a);
		heldByEstimate(w, big, a, { use: 30, reserved: 35, needed: 30 });
	});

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

	test("at 60% with nothing running, a high ticket booked 30% cannot start before the reset: a medium one booked 5% starts by itself [FOX-204 AC3]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		w.relay.setLimits({ nova: LIMIT });
		const { d, agents } = await gateRunner(w, "nova", [A]);
		const [a] = agents;
		await totalSet(w, "nova", a.id, 100);
		await bookingUse(d, "nova", a.id, 0.6);
		const big = await bookedReady(w, d, "Big", 30, "high");
		heldByEstimate(w, big, a, { use: 60, reserved: 0, needed: 30 });
		await runningOn(w, await bookedReady(w, d, "Small", 5), "nova");
		assert.equal(finishTicket(w, big).status, "ready");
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

	test("both waiting tickets have the same priority, the big one approved first: the small one starts by itself [FOX-204 AC4]", async () => {
		const { w, d, big } = await bigWaits("medium");
		const small = await bookedReady(w, d, "Small", 5);
		await runningOn(w, small, "nova");
		const at = (id: number) => finishTicket(w, id).approvedAt ?? "";
		assert.ok(at(big) < at(small), "the big one was approved first");
		assert.equal(finishTicket(w, big).status, "ready");
	});

	test("another agent's account is at 60% with nothing running: the medium ticket booked 5% goes to that agent [FOX-204 AC5]", async () => {
		const { w, d, agents, big } = await bigWaits("high", [A, B]);
		const [a, b] = agents;
		assert.deepEqual(await gateOrder(w.http), [`nova/${a.id}`, `nova/${b.id}`]);
		heldByEstimate(w, big, b, { use: 60, reserved: 0, needed: 30 });
		const small = await bookedReady(w, d, "Small", 5);
		await gateRunsOn(w, small, "nova", b);
		assert.equal(finishTicket(w, big).status, "ready");
	});

	test("the held small ticket's page names the big ticket it waits for, and Start still starts it [FOX-204 AC6]", async () => {
		const { w, d, a, big } = await bigWaits();
		const small = await bookedReady(w, d, "Small", 5);
		await heldBack(w, small, a);
		const page = await bookingPage(w);
		await openTicket(page, small);
		await agentShows(
			ticketDetail(page).locator(".start-block"),
			new RegExp(`\\bFOX-${big}\\b`),
			"the waiting reason names the big ticket",
		);
		assert.equal(finishTicket(w, small).status, "ready");
		await button(ticketDetail(page), "Start").click({ timeout: 5000 });
		await runningOn(w, small, "nova");
		assert.equal(finishTicket(w, big).status, "ready");
	});
});
