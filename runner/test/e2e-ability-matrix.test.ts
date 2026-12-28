/**
 * FOX-224 end to end, the page's half: the Runner tab's one agent × ability
 * matrix, and the slimmed runner cards. World: NOVA with a Claude and a Grok
 * agent, Rho with a Claude one (both Claude agents have the id `claude`).
 * How the matrix is read: fixtures/ability-matrix.ts.
 */

import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page } from "playwright";
import { controlSocket } from "../src/paths.ts";
import {
	ABILITIES,
	hubTicks,
	matrixAgent,
	matrixBox,
	matrixColumn,
	matrixOpen,
	matrixRows,
	matrixTable,
	setTestCaps,
	shownTicks,
	ticksAre,
	withTicks,
} from "./fixtures/ability-matrix.ts";
import { gateAccount, gateRunner } from "./fixtures/agent-gates.ts";
import {
	agentCard,
	agentDetails,
	agentPage,
	agentPut,
	agentShows,
	agentTab,
	agentViews,
} from "./fixtures/agents.ts";
import {
	type AdminPage,
	closeBrowser,
	runnerDetails,
} from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { grokAgent, grokRunner } from "./fixtures/grok.ts";
import { stopRunner } from "./fixtures/reassign.ts";
import { button } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

const PHONE = { width: 390, height: 800 };
const NOVA = "nova/claude";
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

	/** Reloads the page and opens the Runner tab again. */
	async function reload(page: Page) {
		await page.reload();
		await page.locator("nav.tabs").waitFor({ state: "visible" });
		await matrixOpen(page);
	}

	test("one matrix above the cards lists the three agents grouped by runner, each tick as the hub has it; a Claude agent's Draw is empty and there is no Auto-start column [FOX-224 AC1]", async () => {
		const { w, GROK, set } = await threeAgents();
		assert.deepEqual(
			set,
			{
				[NOVA]: {
					Tickets: false,
					Chat: true,
					Art: true,
					Draw: null,
					"Unit tests": false,
					"E2E tests": true,
				},
				[GROK]: {
					Tickets: true,
					Chat: true,
					Art: false,
					Draw: true,
					"Unit tests": false,
					"E2E tests": true,
				},
				[RHO]: {
					Tickets: true,
					Chat: false,
					Art: false,
					Draw: null,
					"Unit tests": true,
					"E2E tests": true,
				},
			},
			"the hub's settings before the page opens",
		);
		const page = await open(w);
		await matrixOpen(page);
		await ticksAre(page, w.http, set, "each agent's settings");
		const rows = await matrixRows(page, Object.keys(set));
		assert.equal(rows.length, 3, "one row per agent");
		const runners = rows.map((r) => r.key.split("/")[0]);
		assert.ok(
			["nova,nova,rho", "rho,nova,nova"].includes(runners.join()),
			`grouped by runner: ${runners}`,
		);
		for (const r of rows.filter((x) => x.key !== GROK))
			assert.equal(r.cells.Draw.text, "", `${r.key}'s Draw cell is empty`);
		const text = await matrixTable(page).textContent();
		assert.doesNotMatch(text ?? "", /auto-?\s?start/i, "no Auto-start");
		const top = await matrixTable(page).boundingBox();
		const card = await page
			.locator("fox-app main > fox-runners article.runner-card")
			.first()
			.boundingBox();
		assert.ok(top && card && top.y + top.height <= card.y, "above the cards");
	});

	test("Chat unticked for one agent stays off after a reload, no other cell changes, and New chat's Agent menu leaves that agent out [FOX-224 AC2]", async () => {
		const { w, grok, set } = await threeAgents();
		const page = await open(w);
		await matrixOpen(page);
		await ticksAre(page, w.http, set, "before");
		await (await matrixBox(page, NOVA, "Chat")).click();
		const want = withTicks(set, NOVA, { Chat: false });
		await ticksAre(page, w.http, want, "only that Chat is off");
		await reload(page);
		await ticksAre(page, w.http, want, "the same after a reload");

		await agentTab(page, "Chat");
		const chat = page.locator("fox-app main > fox-chat");
		await button(chat, "+ New chat").click();
		const form = chat.locator("section.pane.new");
		const runner = form.locator("select[name=runner]");
		await runner
			.locator('option[value="nova"]')
			.waitFor({ state: "attached", timeout: 10_000 });
		await runner.selectOption("nova");
		const agents = form.getByLabel("Agent");
		await agents
			.locator(`option[value="${grok}"]`)
			.waitFor({ state: "attached", timeout: 5000 });
		assert.equal(
			await agents.locator('option[value="claude"]').count(),
			0,
			"the agent with Chat off is not offered",
		);
	});

	test("an offline runner's agent can still be changed in the matrix [FOX-224 AC2]", async () => {
		const { w, set } = await threeAgents();
		const page = await open(w);
		await stopRunner(w, "rho");
		await matrixOpen(page);
		await ticksAre(page, w.http, set, "with Rho offline");
		await (await matrixBox(page, RHO, "Art")).click();
		const want = withTicks(set, RHO, { Art: true });
		await ticksAre(page, w.http, want, "Rho's Art is on");
		await reload(page);
		await ticksAre(page, w.http, want, "the same after a reload");
	});

	test("the Tickets header turns a mixed column all on, then all off, and touches no other column [FOX-224 AC3]", async () => {
		const { w, set } = await threeAgents();
		const page = await open(w);
		await matrixOpen(page);
		await ticksAre(page, w.http, set, "Tickets mixed");
		const all = (on: boolean) =>
			Object.keys(set).reduce((t, a) => withTicks(t, a, { Tickets: on }), set);
		const click = async () =>
			(await matrixColumn(page, "Tickets")).getByRole("button").click();
		await click();
		await ticksAre(page, w.http, all(true), "every agent's Tickets on");
		await click();
		await ticksAre(page, w.http, all(false), "every agent's Tickets off");
	});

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

	test("a Claude agent's header turns all its abilities on, then off; the other agents, its Draw and its runner's tests stay as they were [FOX-224 AC4]", async () => {
		const { w, set } = await threeAgents();
		const page = await open(w);
		await matrixOpen(page);
		await ticksAre(page, w.http, set, "NOVA's claude mixed");
		const click = async () =>
			(await matrixAgent(page, NOVA)).getByRole("button").click();
		const all = (on: boolean) =>
			withTicks(set, NOVA, { Tickets: on, Chat: on, Art: on });
		await click();
		await ticksAre(page, w.http, all(true), "all of NOVA's claude on");
		await click();
		await ticksAre(page, w.http, all(false), "all of NOVA's claude off");
	});

	test("two agents of a runner share one E2E tests cell; unticked, it is off for both after a reload and the other runner's is unchanged [FOX-224 AC5]", async () => {
		const { w, GROK, set } = await threeAgents();
		const page = await open(w);
		await matrixOpen(page);
		await ticksAre(page, w.http, set, "before");
		const shared = async () => {
			const rows = await matrixRows(page, Object.keys(set));
			const cell = (key: string) => {
				const c = rows.find((r) => r.key === key)?.cells["E2E tests"];
				return `${c?.row}:${c?.col}`;
			};
			assert.equal(cell(NOVA), cell(GROK), "NOVA's agents share the cell");
			assert.notEqual(cell(NOVA), cell(RHO), "Rho has a cell of its own");
		};
		await shared();
		await (await matrixBox(page, GROK, "E2E tests")).click();
		const off = { "E2E tests": false };
		const want = withTicks(withTicks(set, NOVA, off), GROK, off);
		await ticksAre(page, w.http, want, "NOVA's E2E tests off");
		await reload(page);
		await shared();
		await ticksAre(page, w.http, want, "the same after a reload");
	});

	test("a card shows only its agent's name, login, quota and login button; thresholds, 5-hour total and Delete are in Details, where a saved threshold survives a reload [FOX-224 AC6]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		// Quota windows to show, as an earlier session left them.
		await mkdir(w.paths.nova.stateDir, { recursive: true });
		await writeFile(
			join(w.paths.nova.stateDir, "quota.json"),
			JSON.stringify({
				windows: {
					five_hour: {
						utilization: 0.12,
						resetsAt: Date.now() + 3 * 3_600_000,
						status: "allowed",
					},
				},
				resumes: [],
				observedAt: Date.now(),
			}),
			{ mode: 0o600 },
		);
		const { d } = await gateRunner(w, "nova", [gateAccount("1")]);
		const page = await open(w);
		const card = await agentCard(page, "nova");
		const LOGIN = /^Log in( again)?$/;
		await agentShows(card, /claude · claude/, "the agent's name", 10_000);
		await card
			.getByText(/Logged in/)
			.filter({ visible: true })
			.first()
			.waitFor();
		await card.getByText(/12%/).filter({ visible: true }).first().waitFor();
		await card.getByRole("button", { name: LOGIN }).first().waitFor();

		const abilities = new RegExp(`^(${ABILITIES.join("|")})$`);
		const face = {
			"ability checkbox": card.getByRole("checkbox", { name: abilities }),
			"agent's Auto-start": card.getByRole("checkbox", { name: /auto-start/i }),
			"stop threshold": card.getByText(/Stop at/),
			"5-hour total": card.getByText(/5-hour total/),
			Delete: card.getByRole("button", { name: "Delete", exact: true }),
		};
		for (const [what, l] of Object.entries(face))
			assert.equal(
				await l.filter({ visible: true }).count(),
				0,
				`no ${what} on the card`,
			);

		const FIVE = "Stop at 5-hour usage (%)";
		const section = await agentDetails(page, "nova", "claude");
		const dialog = await runnerDetails(card);
		await section
			.getByLabel("Stop at 7-day usage (%)", { exact: true })
			.waitFor();
		await section
			.getByText(/5-hour total/)
			.first()
			.waitFor();
		await section
			.getByRole("button", { name: "Delete", exact: true })
			.waitFor();
		assert.equal(
			await dialog.getByRole("checkbox", { name: abilities }).count(),
			0,
			"no ability checkbox in Details",
		);
		await section.getByLabel(FIVE, { exact: true }).fill("55");
		await section
			.getByRole("button", { name: "Save thresholds", exact: true })
			.click();
		await waitFor(
			() =>
				(
					agentViews(d, "nova")?.[0] as
						| { thresholds?: { five_hour?: number } }
						| undefined
				)?.thresholds?.five_hour === 55,
			"the hub has the new threshold",
			5000,
		);
		await page.reload();
		await page.locator("nav.tabs").waitFor({ state: "visible" });
		const again = await agentDetails(page, "nova", "claude");
		await waitFor(
			async () =>
				(await again.getByLabel(FIVE, { exact: true }).inputValue()) === "55",
			"the threshold after a reload",
			5000,
		);
	});

	test("at 390px the matrix scrolls in its own area with the agent names still in view, and the page has no sideways scroll [FOX-224 AC7]", async () => {
		const { w, set } = await threeAgents();
		const page = await open(w);
		await page.setViewportSize(PHONE);
		await matrixOpen(page);
		await waitFor(
			async () =>
				Object.keys(await shownTicks(page, Object.keys(set))).length === 3,
			"the three agents listed",
			5000,
		);
		// Fully right: every box around the table that scrolls sideways.
		await matrixTable(page).evaluate((t) => {
			for (let e: Element | null = t; e; e = e.parentElement)
				e.scrollLeft = e.scrollWidth;
		});
		const last = await matrixColumn(page, "E2E tests");
		const inView = (l: typeof last) =>
			l.evaluate((e) => {
				const r = e.getBoundingClientRect();
				return r.width > 0 && r.left >= -1 && r.right <= innerWidth + 1;
			});
		assert.ok(await inView(last), "the last column is reached by scrolling");
		for (const agent of Object.keys(set)) {
			const head = await matrixAgent(page, agent);
			assert.ok(await inView(head), `${agent}'s name is in view`);
			await head.scrollIntoViewIfNeeded();
			const onTop = await head.evaluate((e) => {
				const r = e.getBoundingClientRect();
				const at = document.elementFromPoint(
					r.left + r.width / 2,
					r.top + r.height / 2,
				);
				return e.contains(at);
			});
			assert.ok(onTop, `nothing covers ${agent}'s name`);
		}
		const over = await page.evaluate(() => {
			const e = document.documentElement;
			return Math.max(e.scrollWidth, document.body.scrollWidth) - e.clientWidth;
		});
		assert.ok(over <= 0, `the page is ${over}px wider than the screen`);
	});
});
