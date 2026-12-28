/**
 * FOX-196 end to end, the start check: 5-hour use, what the running tickets
 * of the account still have booked and this ticket's booking, against the
 * account's threshold (the default 80%). Totals are set by hand, $100 where
 * the numbers allow, so $1 is 1%. Names: fixtures/booking.ts.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import {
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
	finishReady,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { runningOn } from "./fixtures/reassign.ts";
import { button, openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";

const A = gateAccount("1");
const B = gateAccount("2");

const staysReady = (w: FinishWorld, id: number) =>
	finishHolds(
		() => finishTicket(w, id).status === "ready",
		`ticket ${id} waits`,
		1500,
	);

/** NOVA with room for two, a $100 account, and a running ticket booked at `usd` that spent `spent`. */
async function oneRunning(usd: number, spent: number, use: number) {
	const w = await finishWorld({ order: ["nova", "rho"] });
	w.relay.setLimits({ nova: 2 });
	const { d, agents } = await gateRunner(w, "nova", [A]);
	await totalSet(w, "nova", agents[0].id, 100);
	const id = await bookedReady(w, d, "Running", usd);
	const sid = await gateRunsOn(w, id, "nova", agents[0]);
	await bookingSpend(w, d, id, sid, spent);
	await bookingUse(d, "nova", agents[0].id, use);
	return { w, d, id, sid };
}

before(() => finishSetup("fox-e2e-booking-start-", { web: true }));
afterEach(async () => {
	await bookingPagesClose();
	await finishTeardown();
});
after(() => closeBrowser());

describe("starting tickets by their booking (FOX-196)", () => {
	test("both accounts at 60%, A's total four times B's: a ticket booked at 30% of B's goes to A, though B is first in the order [FOX-196 AC6]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d, agents } = await gateRunner(w, "nova", [B, A]);
		const [b, a] = agents;
		assert.deepEqual(await gateOrder(w.http), [`nova/${b.id}`, `nova/${a.id}`]);
		await totalSet(w, "nova", b.id, 100);
		await totalSet(w, "nova", a.id, 400);
		await bookingUse(d, "nova", b.id, 0.6);
		await bookingUse(d, "nova", a.id, 0.6);
		await gateRunsOn(w, await bookedReady(w, d, "One", 30), "nova", a);
	});

	test("at 50%, a running ticket booked 20% that used 15%: another booked 20% starts by itself (50 + 5 + 20) [FOX-196 AC7]", async () => {
		const { w, d } = await oneRunning(20, 15, 0.5);
		await runningOn(w, await bookedReady(w, d, "Two", 20), "nova");
	});

	test("at 50%, a running ticket booked 20% that used only 5%: another booked 20% waits (50 + 15 + 20), and starts by itself once the running one has used 15% [FOX-196 AC7]", async () => {
		const { w, d, id, sid } = await oneRunning(20, 5, 0.5);
		const next = await bookedReady(w, d, "Two", 20);
		await staysReady(w, next);
		await bookingSpend(w, d, id, sid, 15);
		await runningOn(w, next, "nova");
	});

	test("at 0% with nothing running, a ticket booked at twice the account's whole total still starts by itself [FOX-196 AC8]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d, agents } = await gateRunner(w, "nova", [A]);
		await totalSet(w, "nova", agents[0].id, 50);
		await bookingUse(d, "nova", agents[0].id, 0);
		await runningOn(w, await bookedReady(w, d, "Huge", 100), "nova");
	});

	test("an account with no total, measured or typed, counts 20% a ticket: at 60% it waits, at 50% it starts [FOX-196 AC9]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d, agents } = await gateRunner(w, "nova", [A]);
		await bookingUse(d, "nova", agents[0].id, 0.6);
		const id = await finishReady(w, "One");
		await staysReady(w, id);
		await bookingUse(d, "nova", agents[0].id, 0.5);
		await runningOn(w, id, "nova");
	});

	test("held by the estimate: Start is disabled, and the detail gives the 5-hour use, what the running ticket still reserves and what this one needs [FOX-196 AC10]", async () => {
		// 55 + (20 - 8) + 17 = 84.
		const { w, d } = await oneRunning(20, 8, 0.55);
		const id = await bookedReady(w, d, "Two", 17);
		const page = await bookingPage(w);
		await openTicket(page, id);
		const why = ticketDetail(page).locator(".start-block");
		for (const [pct, what] of [
			[55, "the 5-hour use"],
			[12, "what the running ticket still reserves"],
			[17, "what this ticket needs"],
		])
			await agentShows(why, new RegExp(`\\b${pct}%`), `it gives ${what}`);
		assert.equal(await button(ticketDetail(page), "Start").isDisabled(), true);
		await staysReady(w, id);
	});
});
