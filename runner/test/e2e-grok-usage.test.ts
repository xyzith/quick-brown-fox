/**
 * FOX-230 end to end: a Grok account's weekly use, read from its CLI without
 * a prompt: on the card, against the account's 7-day threshold, and what a
 * failed reading or a refused login does. World: fixtures/finish-world.ts;
 * the fake CLI: fixtures/fake-grok.mjs, driven by fixtures/grok-usage.ts.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { resetText } from "@fox/shared";
import type { Locator, Page } from "playwright";
import { gateChat, gateShut } from "./fixtures/agent-gates.ts";
import {
	agentCard,
	agentDetails,
	agentPut,
	agentSection,
	agentShows,
	detailsClose,
} from "./fixtures/agents.ts";
import { artWorld } from "./fixtures/art.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import {
	drawAgent,
	drawTicket,
	fakeDraws,
	isPicture,
	ticketDraw,
} from "./fixtures/draw.ts";
import {
	type FinishWorld,
	finishHolds,
	finishReady,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import {
	FAKE_GROK,
	grokHome,
	grokPage,
	grokRuns,
	grokSession,
} from "./fixtures/grok.ts";
import {
	acpMethods,
	grokBilling,
	readAgain,
	setAgentOrder,
	USAGE_OFTEN,
	usageRunner,
	weekEnd,
} from "./fixtures/grok-usage.ts";
import { runningOn } from "./fixtures/reassign.ts";
import { waitFor } from "./fixtures/util.ts";

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-grok-usage-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

const world = () => finishWorld({ order: ["nova", "rho"] });

/** A page paired with NOVA. */
async function open(w: FinishWorld): Promise<Page> {
	admin = await grokPage(w, "nova");
	return admin.page;
}

const cardOf = async (page: Page, agent: string) =>
	agentSection(await agentCard(page, "nova"), agent);

const showsUse = (card: Locator, percent: number) =>
	agentShows(
		card,
		new RegExp(`7d ${percent}%`),
		`the card shows 7d ${percent}%`,
		8000,
	);

/** An error of Grok's for a used-up quota, until three hours from now. */
const limitReset = () =>
	`${new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 19)}Z`;

const staysReady = (w: FinishWorld, id: number) =>
	finishHolds(
		() => finishTicket(w, id).status === "ready",
		`ticket ${id} waits`,
		1500,
	);

/** Ticket `id` runs on `role` with `agent`. */
async function runsWith(
	w: FinishWorld,
	id: number,
	role: "nova" | "rho",
	agent: string,
) {
	await runningOn(w, id, role);
	assert.equal(finishTicket(w, id).agent, agent, `ticket ${id}'s agent`);
}

describe("a Grok account's weekly use (FOX-230)", () => {
	test("5% used: the card shows 7d 5%, its reset and the plan, and no prompt was sent to get it [FOX-230 AC1]", async () => {
		const w = await world();
		const { agent, home } = await usageRunner(w, "nova", 5);
		const card = await cardOf(await open(w), agent);
		await showsUse(card, 5);
		const text = (await card.textContent()) ?? "";
		assert.ok(
			text.includes("3d4h") || text.includes(resetText(weekEnd)),
			`the reset time: ${text}`,
		);
		assert.match(text, /SuperGrok/, "the plan");
		assert.doesNotMatch(text, /5h \d+%/, "no 5-hour window");
		const methods = await acpMethods(home);
		assert.deepEqual(
			methods.filter((m) => /prompt|session/i.test(m)),
			[],
			"no session and no prompt over ACP",
		);
		assert.deepEqual(await grokRuns(home), [], "no prompt run");
	});

	test("the use is read again while a chat of the agent is still in its turn [FOX-230 AC1]", async () => {
		const w = await world();
		const { d, agent, home } = await usageRunner(w, "nova", 5);
		const card = await cardOf(await open(w), agent);
		await showsUse(card, 5);
		const sid = await gateChat(d, "nova", agent, "SUBAGENT 6000");
		await waitFor(
			async () => (await grokRuns(home)).length === 1,
			"the chat's turn began",
		);
		await grokBilling(home, 7);
		await showsUse(card, 7);
		assert.equal((await grokSession(d, "nova", sid))?.busy, true, "still busy");
	});

	test("92% read by one runner, threshold 90%: the next ticket goes to neither of the account's Grok agents, first in the order, but to another agent [FOX-230 AC2]", async () => {
		const w = await world();
		w.relay.setLimits({ nova: 2, rho: 2 });
		const nova = await usageRunner(w, "nova", 5, "user-1");
		// Rho's own CLI cannot tell: it knows only by the account.
		const rho = await usageRunner(w, "rho", "no method", "user-1");
		await agentPut(w.http, "rho", "claude", { tickets: true });
		await setAgentOrder(w, [
			`nova/${nova.agent}`,
			`rho/${rho.agent}`,
			"nova/claude",
			"rho/claude",
		]);
		await runsWith(w, await finishReady(w, "one"), "nova", nova.agent);
		await grokBilling(nova.home, 92);
		await gateShut(rho.d, "nova", nova.agent);
		await gateShut(rho.d, "rho", rho.agent);
		await runsWith(w, await finishReady(w, "two"), "rho", "claude");
	});

	test("the owner saves 50 as the 7-day threshold in one agent's Details: both agents of the account show it and stop at it, and there is no 5-hour threshold or total [FOX-230 AC3]", async () => {
		const w = await world();
		w.relay.setLimits({ nova: 2, rho: 2 });
		const nova = await usageRunner(w, "nova", 60, "user-1");
		const rho = await usageRunner(w, "rho", 60, "user-1");
		const page = await open(w);
		await showsUse(await cardOf(page, nova.agent), 60);
		// Under the default 90%, 60% used stops nothing.
		await runsWith(w, await finishReady(w, "one"), "nova", nova.agent);
		const both = [
			["nova", nova.agent],
			["rho", rho.agent],
		] as const;
		const shows = async (want: string) => {
			for (const [role, agent] of both) {
				const s = await agentDetails(page, role, agent);
				const box = s.getByLabel("Stop at 7-day usage (%)", { exact: true });
				await box
					.waitFor({ timeout: 5000 })
					.catch(() => assert.fail(`${role}'s Details has the 7-day box`));
				await waitFor(
					async () => (await box.inputValue()) === want,
					`${role}'s threshold is ${want}`,
					5000,
				);
				assert.deepEqual(
					await s
						.getByText(/5-hour/i)
						.filter({ visible: true })
						.allTextContents(),
					[],
					"nothing about 5 hours",
				);
			}
		};
		await shows("90");
		const s = await agentDetails(page, "nova", nova.agent);
		await s.getByLabel("Stop at 7-day usage (%)", { exact: true }).fill("50");
		await s.getByRole("button", { name: /^Save thresholds?$/ }).click();
		await shows("50");
		await detailsClose(page);
		for (const [role, agent] of both) await gateShut(rho.d, role, agent);
		await staysReady(w, await finishReady(w, "two"));
	});

	test("the CLI no longer has the method: the card keeps the last use, a ticket still starts, and a quota error still shuts the agent [FOX-230 AC4]", async () => {
		const w = await world();
		w.relay.setLimits({ nova: 2 });
		const { d, agent, home } = await usageRunner(w, "nova", 5);
		const card = await cardOf(await open(w), agent);
		await showsUse(card, 5);
		await grokBilling(home, "no method");
		await readAgain(home);
		await showsUse(card, 5);
		await runsWith(w, await finishReady(w, "one"), "nova", agent);
		await gateChat(
			d,
			"nova",
			agent,
			`FAIL usage_limit_reached: You have hit your usage limit. Resets at ${limitReset()}`,
		);
		await gateShut(d, "nova", agent);
		await agentShows(card, /Quota used up/, "the card says it is used up");
		await readAgain(home);
		await staysReady(w, await finishReady(w, "two"));
	});

	test("the reading finds the login refused and the CLI empties it: the card says Not logged in and no ticket goes there [FOX-230 AC5]", async () => {
		const w = await world();
		const { agent, home } = await usageRunner(w, "nova", 5);
		const card = await cardOf(await open(w), agent);
		await agentShows(card, /Logged in/, "logged in at first");
		await grokBilling(home, "rejected");
		await agentShows(card, /Not logged in/, "the card says so", 8000);
		await staysReady(w, await finishReady(w, "one"));
	});

	test("Draw at 92% of a 90% threshold: ticket draw still makes the picture; once a draw is refused for the quota, the next ones fail and say so [FOX-230 AC6]", async () => {
		const a = await artWorld("claude", {
			runner: { grok: FAKE_GROK, ...USAGE_OFTEN },
		});
		const grok = await drawAgent(a, true);
		const home = grokHome(a.w, "nova", grok);
		const { env, dir } = await drawTicket(a);
		await grokBilling(home, 92);
		await gateShut(a.d, "nova", grok);
		const draw = (prompt: string, out: string) =>
			ticketDraw(env, ["--prompt", prompt, "--out", out]);
		const ok = await draw("a lamp", "1.png");
		assert.equal(ok.code, 0, ok.stderr);
		await isPicture(join(dir, "1.png"));
		assert.equal((await fakeDraws(a.w, grok)).length, 1);

		const refused = await draw(`DRAWQUOTA ${limitReset()}`, "2.png");
		assert.notEqual(refused.code, 0, "the account is used up");
		assert.match(refused.stderr, /quota/i);
		// A reading of 92% meanwhile does not open it again.
		await readAgain(home);
		const next = await draw("a lamp", "3.png");
		assert.notEqual(next.code, 0, "still used up");
		assert.match(next.stderr, /quota.*used up/i);
		assert.equal((await fakeDraws(a.w, grok)).length, 1, "nothing drawn");
	});
});
