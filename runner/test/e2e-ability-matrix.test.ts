/**
 * FOX-224 end to end, the page's half: the Runner tab's one agent × ability
 * matrix. World: NOVA with a Claude and a Grok
 * agent, Rho with a Claude one (both Claude agents have the id `claude`).
 * How the matrix is read: fixtures/ability-matrix.ts.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { controlSocket } from "../src/paths.ts";
import {
	hubTicks,
	matrixBox,
	matrixColumn,
	matrixOpen,
	setTestCaps,
	ticksAre,
	withTicks,
} from "./fixtures/ability-matrix.ts";
import { gateAccount, gateRunner } from "./fixtures/agent-gates.ts";
import { agentPage, agentPut } from "./fixtures/agents.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { grokAgent, grokRunner } from "./fixtures/grok.ts";
import { waitFor } from "./fixtures/util.ts";

const RHO = "rho/claude";

describe("FOX-224: the ability matrix", { timeout: 600_000 }, () => {
	let pages: AdminPage[] = [];

	before(() => finishSetup("fox-e2e-ability-matrix-", { web: true }));
	afterEach(async () => {
		for (const a of pages) await a.context.close().catch(() => {});
		pages = [];
		await finishTeardown();
	});
	after(() => closeBrowser());

	/** A page paired with NOVA. */
	async function open(w: FinishWorld) {
		const a = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
		pages.push(a);
		return a.page;
	}

	/** Two runners, three agents, with mixed settings. */
	async function threeAgents() {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d } = await grokRunner(w, "nova");
		const grok = await grokAgent(w, d, "nova");
		await gateRunner(w, "rho", [gateAccount("2")]);
		await agentPut(w.http, "nova", "claude", {
			tickets: false,
			chat: true,
			art: true,
		});
		await agentPut(w.http, "nova", grok, {
			tickets: true,
			chat: true,
			art: false,
			draw: true,
		});
		await agentPut(w.http, "rho", "claude", {
			tickets: true,
			chat: false,
			art: false,
		});
		await setTestCaps(w.http, "nova", { "test-unit": false, "test-e2e": true });
		await setTestCaps(w.http, "rho", { "test-unit": true, "test-e2e": true });
		return { w, d, grok, GROK: `nova/${grok}`, set: await hubTicks(w.http) };
	}

	test("a header clicked while a box in its column is still being saved goes by that box's new value [FOX-224 AC3]", async () => {
		const { w, GROK, set } = await threeAgents();
		await agentPut(w.http, "rho", "claude", { chat: true });
		const page = await open(w);
		await matrixOpen(page);
		const all = withTicks(set, RHO, { Chat: true });
		await ticksAre(page, w.http, all, "every agent's Chat on");
		const header = (await matrixColumn(page, "Chat")).getByRole("button");
		const box = await matrixBox(page, GROK, "Chat");
		// The unticking reaches the hub only after the header was clicked.
		let release = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		let puts = 0;
		await page.route("**/admin/api/runners/*/agents/*", async (route) => {
			if (++puts === 1) await held;
			await route.continue();
		});
		await box.click();
		await waitFor(() => puts === 1, "the box's save is out");
		// Not all on any more, so the header turns them all on: only this one.
		await header.click();
		await waitFor(() => puts === 2, "the header's save is out");
		assert.equal(await box.isChecked(), true, "shown on at once");
		release();
		// Held back, the unticking is the last the hub hears of that box.
		const want = withTicks(all, GROK, { Chat: false });
		await ticksAre(page, w.http, want, "the header turned no other Chat off");
	});
});
