/**
 * FOX-209 end to end: the estimates follow recent data. An account's 5-hour
 * total on the agent card follows a changed quota within 20% of use, and a
 * ticket's booking rests on the last 10 done tickets like it. The real page
 * in Chromium, a real hub, a real runner with fake claude. The estimates
 * themselves (FOX-196): e2e-booking.test.ts. Names: fixtures/booking.ts.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Weight } from "@fox/shared";
import type { Page } from "playwright";
import { gateAccount, gateChat, gateRunner } from "./fixtures/agent-gates.ts";
import { agentDetails, agentViews } from "./fixtures/agents.ts";
import {
	bookingFinish,
	bookingMeasure,
	bookingPage,
	bookingPagesClose,
	bookingShown,
	bookingTurn,
	FROM_HISTORY,
	totalAutomatic,
	totalShown,
} from "./fixtures/booking.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { sessionIdle } from "./fixtures/reassign.ts";
import { openTicket } from "./fixtures/tickets-ui.ts";
import { eventually } from "./fixtures/usage.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

const X = gateAccount("1");
/** The booking rests on the last 10: a "10" near a word for recent. */
const LAST_10 =
	"(?=[^$]{0,160}(?:\\b(?:last|latest|newest|recent)[^$]{0,40}\\b10\\b|\\b10\\b[^$]{0,40}\\b(?:last|latest|newest|recent)))";

before(() => finishSetup("fox-e2e-booking-recent-", { web: true }));
afterEach(async () => {
	await bookingPagesClose();
	await finishTeardown();
});
after(() => closeBrowser());

describe("an account's 5-hour total follows recent use (FOX-209)", () => {
	/** One agent on one account, whose chat spends within one 5-hour window. */
	async function meter() {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d, agents } = await gateRunner(w, "nova", [X]);
		const agent = agents[0].id;
		const sid = await gateChat(d, "nova", agent, "COST 0");
		await sessionIdle(w, "nova", sid);
		const end = Math.floor(Date.now() / 1000) + 4 * 3600;
		/** The window is at `percent`; then `usd` is spent, before the next rise. */
		const turn = async (percent: number, usd: number) => {
			const five = percent / 100;
			await bookingTurn(w, d, "nova", sid, bookingMeasure(five, end, usd));
			await waitFor(() => {
				const v = agentViews(d, "nova")?.find((a) => a.id === agent) as
					| { quota?: { windows?: Record<string, { utilization: number }> } }
					| undefined;
				return v?.quota?.windows?.five_hour?.utilization === five;
			}, `the hub has ${percent}%`);
		};
		const section = (page: Page) => agentDetails(page, "nova", agent);
		return { w, turn, section };
	}

	/** 50% at `was` per 10% (shown as `total`), then 20% more at `now`; the page after each. */
	async function changed(was: number, total: number, now: number) {
		const { w, turn, section } = await meter();
		for (let i = 0; i < 5; i++) await turn(i * 10, was);
		// The use at 50% closes the last rise at `was`.
		await turn(50, now);
		const page = await bookingPage(w);
		await totalShown(await section(page), total, "automatic", 0.05);
		await turn(60, now);
		await turn(70, 0);
		return () => section(page).then(totalAutomatic);
	}

	test("$8 per 10% of the window: about $80; then $4 per 10% for 20% more use: the card's automatic total is below $55 [FOX-209 AC1]", async () => {
		const shown = await changed(8, 80, 4);
		await eventually(async () => {
			const n = await shown();
			assert.ok(n < 55, `a total of $${n}, not below $55`);
		}, 8000);
	});

	test("$4 per 10% of the window: about $40; then $8 per 10% for 20% more use: the card's automatic total is above $65 [FOX-209 AC2]", async () => {
		const shown = await changed(4, 40, 8);
		await eventually(async () => {
			const n = await shown();
			assert.ok(n > 65, `a total of $${n}, not above $65`);
		}, 8000);
	});

	test("$0.80 per 1% for 50% of the window: about $80; one 1% that cost $1.60 moves the card's automatic total by less than 10% [FOX-209 AC3]", async () => {
		const { w, turn, section } = await meter();
		for (let i = 0; i < 50; i++) await turn(i, 0.8);
		await turn(50, 1.6);
		const page = await bookingPage(w);
		await totalShown(await section(page), 80, "automatic", 0.05);
		const was = await totalAutomatic(await section(page));
		await turn(51, 0);
		// Loaded anew, the page shows what the hub has at 51%.
		await page.reload();
		await waitFor(() => page.locator("nav.tabs").isVisible(), "the page");
		const now = await eventually(
			async () => totalAutomatic(await section(page)),
			8000,
		);
		assert.ok(
			Math.abs(now - was) < was * 0.1,
			`from $${was} to $${now}: 10% or more`,
		);
	});
});

describe("a ticket's booking follows the last done tickets (FOX-209)", () => {
	const draft = (w: FinishWorld, title: string, weight: Weight = "light") =>
		w.tickets.create(
			{
				title,
				repo: "fox",
				story: `${title}.`,
				acceptance: ["One", "Two", "Three", "Four", "Five", "Six"],
				weight,
			},
			"user",
		).id;
	const ten = (f: () => number) => Array.from({ length: 10 }, f);

	test("10 done tickets of $10, then 10 of the same class done at $20: a new draft is booked at $20, from the last 10 done; ids, later edits and other classes do not count [FOX-209 AC4]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d } = await gateRunner(w, "nova", [X]);
		// The dear ones have the lower ids, and are done last.
		const dear = ten(() => draft(w, "Dear"));
		const cheap = ten(() => draft(w, "Cheap"));
		const heavy = ten(() => draft(w, "Heavy", "heavy"));
		for (const id of cheap) await bookingFinish(w, d, id, 10);
		await sleep(20);
		for (const id of dear) await bookingFinish(w, d, id, 20);
		await sleep(20);
		for (const id of heavy) await bookingFinish(w, d, id, 50);
		await sleep(20);
		// Every cheap one is edited after all were done.
		for (const id of cheap) {
			w.tickets.setPriority(id, "high", "user");
			w.tickets.addManualStep(id, { title: "Look", note: "Look." }, "user");
		}
		const updated = (id: number) => finishTicket(w, id).updatedAt;
		assert.ok(updated(cheap[0]) > updated(dear[9]), "edited later");
		const id = draft(w, "New");
		const page = await bookingPage(w);
		await openTicket(page, id);
		await bookingShown(page, 20, `(?=${FROM_HISTORY})${LAST_10}`);
	});
});
