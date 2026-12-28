/**
 * FOX-178 end to end, the page's half: the Runner tab's order of agents
 * across runners, and the ticket detail naming what holds a ready ticket.
 * World, helpers and the assumed order surface: fixtures/agent-gates.ts.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page } from "playwright";
import { controlSocket } from "../src/paths.ts";
import {
	gateAccount,
	gateChat,
	gateEmail,
	gateOrder,
	gateOrderMove,
	gateOrderOpen,
	gateOrderShown,
	gateRunner,
	gateRunsOn,
	gateShut,
} from "./fixtures/agent-gates.ts";
import { agentPage, agentPut, agentShows } from "./fixtures/agents.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishReady,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { autoStart } from "./fixtures/reassign.ts";
import { openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

const X = gateAccount("1");
const Y = gateAccount("2");
const Z = gateAccount("3");

let pages: AdminPage[] = [];

/** A page paired with NOVA. */
async function novaPage(w: FinishWorld) {
	const a = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
	pages.push(a);
	return a.page;
}

/** What the open ticket's detail says holds it. */
const blockShows = (page: Page, want: RegExp, what: string) =>
	agentShows(ticketDetail(page).locator(".start-block"), want, what, 10_000);

before(() => finishSetup("fox-e2e-agent-gates-ui-", { web: true }));
afterEach(async () => {
	for (const a of pages) await a.context.close().catch(() => {});
	pages = [];
	await finishTeardown();
});
after(() => closeBrowser());

describe("the agent order on the Runner tab (FOX-178)", () => {
	/** NOVA with two agents, Rho with one, limits 2 and 1, the order in view. */
	async function threeAgents() {
		const w = await finishWorld({ order: ["nova", "rho"] });
		w.relay.setLimits({ nova: 2, rho: 1 });
		const { agents: n } = await gateRunner(w, "nova", [X, Y]);
		const { agents: p } = await gateRunner(w, "rho", [Z]);
		const page = await novaPage(w);
		await gateOrderOpen(page);
		const [a, b, x] = [`nova/${n[0].id}`, `nova/${n[1].id}`, `rho/${p[0].id}`];
		assert.deepEqual(await gateOrderShown(page), [a, b, x], "order at first");
		/** The hub has `want`, and a reloaded page shows it. */
		const kept = async (want: string[]) => {
			await waitFor(
				async () => (await gateOrder(w.http)).join() === want.join(),
				`the hub keeps ${want.join()}`,
			);
			await page.reload();
			await gateOrderOpen(page);
			assert.deepEqual(await gateOrderShown(page), want, "after a reload");
		};
		return { w, n, p, page, a, b, x, kept };
	}

	test("the owner moves Rho's agent to the top: kept over a reload, and an unrun ticket goes to Rho first, then NOVA [FOX-178 AC2]", async () => {
		const { w, n, p, page, a, b, x, kept } = await threeAgents();
		await gateOrderMove(page, { runner: "rho", agent: p[0].id }, -2);
		await kept([x, a, b]);
		await gateRunsOn(w, await finishReady(w, "一"), "rho", p[0]);
		await gateRunsOn(w, await finishReady(w, "二"), "nova", n[0]);
	});

	test("the owner puts Rho's agent between NOVA's two: kept over a reload, and tickets go NOVA's first, Rho's, NOVA's second [FOX-178 AC2]", async () => {
		const { w, n, p, page, a, b, x, kept } = await threeAgents();
		await gateOrderMove(page, { runner: "rho", agent: p[0].id }, -1);
		await kept([a, x, b]);
		await gateRunsOn(w, await finishReady(w, "一"), "nova", n[0]);
		await agentPut(w.http, "nova", n[0].id, { tickets: false });
		await gateRunsOn(w, await finishReady(w, "二"), "rho", p[0]);
		await gateRunsOn(w, await finishReady(w, "三"), "nova", n[1]);
	});
});

describe("the ticket detail says what holds a ready ticket (FOX-178)", () => {
	test("a full machine: the detail names NOVA and its limit [FOX-178 AC5]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		w.relay.setLimits({ nova: 1 });
		const { agents: n } = await gateRunner(w, "nova", [X, Y]);
		await gateRunsOn(w, await finishReady(w, "一"), "nova", n[0]);
		const id = await finishReady(w, "二");
		const page = await novaPage(w);
		await openTicket(page, id);
		await blockShows(page, /NOVA.*(limit|full)/i, "NOVA is full");
	});

	test("a shut account: the detail names the account or its agents, and the quota [FOX-178 AC5]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d, agents: n } = await gateRunner(w, "nova", [X, X]);
		await gateChat(d, "nova", n[0].id, "REJECT 3600");
		await gateShut(d, "nova", n[0].id);
		const id = await finishReady(w, "一");
		const page = await novaPage(w);
		await openTicket(page, id);
		await blockShows(page, /quota/i, "the quota holds it");
		await blockShows(
			page,
			new RegExp(`${gateEmail(X).replaceAll(".", "\\.")}|${n[0].id}`),
			"which account or agents",
		);
	});

	test("a paused runner: the detail names NOVA as paused [FOX-178 AC5]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d } = await gateRunner(w, "nova", [X]);
		await autoStart(w, d, "nova", false);
		const id = await finishReady(w, "一");
		const page = await novaPage(w);
		await openTicket(page, id);
		await blockShows(
			page,
			/NOVA.*(paused|auto-start (is )?off)/i,
			"NOVA is paused",
		);
	});
});

describe("a manual Start (FOX-178)", () => {
	test("NOVA paused and its first agent's account used up: Start is on and runs the ticket with the second agent [FOX-178 AC3]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d, agents: n } = await gateRunner(w, "nova", [X, Y]);
		await gateChat(d, "nova", n[0].id, "REJECT 3600");
		await gateShut(d, "nova", n[0].id);
		await autoStart(w, d, "nova", false);
		const id = await finishReady(w, "一");
		const page = await novaPage(w);
		await openTicket(page, id);
		await ticketDetail(page)
			.getByRole("button", { name: "Start", exact: true })
			.click();
		await gateRunsOn(w, id, "nova", n[1]);
	});
});
