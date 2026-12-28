/**
 * FOX-175 end to end: a Grok account's quota, known only from the errors its
 * CLI ends with: shut for every agent of the account (same label, or same
 * user id in the login) until the reset, or for an hour; an ordinary chat
 * says so and is not resumed. World: fixtures/finish-world.ts; the fake
 * CLI's commands: fixtures/fake-grok.mjs.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { type RunnerId, resetText } from "@fox/shared";
import type { Page } from "playwright";
import type { DeviceClient } from "../src/devtools/device.ts";
import { gateChat, gateShut } from "./fixtures/agent-gates.ts";
import {
	agentCard,
	agentDetails,
	agentPut,
	agentViews,
} from "./fixtures/agents.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import {
	finishHolds,
	finishReady,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import {
	type GrokWho,
	grokAgent,
	grokHome,
	grokIdle,
	grokLabel,
	grokNewChat,
	grokPage,
	grokPane,
	grokReply,
	grokRunner,
	grokRuns,
	grokSend,
	grokUsedUp,
} from "./fixtures/grok.ts";
import { runningOn } from "./fixtures/reassign.ts";
import { button } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

const HOUR = 3_600_000;
const ROLES = ["nova", "rho"] as const;

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-grok-quota-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

/** `ms` as the CLI writes a reset: whole seconds. */
const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
const limitError = (at: string) =>
	`FAIL usage_limit_reached: You have hit your usage limit. Resets at ${at}`;

/** NOVA and Rho, each with a Grok agent; only the Grok agents take tickets. */
async function two(who: Record<(typeof ROLES)[number], GrokWho>) {
	const w = await finishWorld({ order: ["nova", "rho"] });
	const grok = {} as Record<RunnerId, string>;
	let d = undefined as unknown as DeviceClient;
	for (const role of ROLES) {
		d = (await grokRunner(w, role)).d;
		await agentPut(w.http, role, "claude", { tickets: false });
		grok[role] = await grokAgent(w, d, role, who[role]);
	}
	return { w, d, grok };
}

/** Shows `role`'s card, saying `agent` is used up until one of `when()`. */
async function cardUsedUp(
	page: Page,
	role: RunnerId,
	agent: string,
	when: () => string[],
) {
	await grokUsedUp(await agentCard(page, role), agent, when);
	await page.keyboard.press("Escape");
}

describe("a Grok account's quota (FOX-175)", () => {
	for (const by of ["account label", "user id"])
		test(`two runners' Grok agents with the same ${by}: a quota error on one shuts both until the reset it names; a ready ticket goes to neither, both cards say so [FOX-175 AC10]`, async () => {
			const label = by === "account label";
			// The label case: logins that name no account at all.
			const who = label ? {} : { user_id: "user-1", email: "g@example.com" };
			const { w, d, grok } = await two({ nova: who, rho: who });
			admin = await grokPage(w, "nova");
			const { page } = admin;
			if (label) {
				const section = await agentDetails(page, "nova", grok.nova);
				await section.getByLabel("Account label").fill("shared");
				await button(section, "Save label").click();
				await page.keyboard.press("Escape");
				await grokLabel(d, "rho", grok.rho, "shared");
			}
			const at = iso(Date.now() + 3 * HOUR);
			await gateChat(d, "nova", grok.nova, limitError(at));
			await gateShut(d, "nova", grok.nova);
			for (const role of ROLES)
				await cardUsedUp(page, role, grok[role], () => [
					resetText(Date.parse(at)),
				]);
			const id = await finishReady(w, "one");
			await finishHolds(
				() => finishTicket(w, id).status === "ready",
				"the ticket goes to neither Grok agent",
				1500,
			);
			// The scheduler would give it: an agent of another account gets it.
			await agentPut(w.http, "rho", "claude", { tickets: true });
			await runningOn(w, id, "rho");
			assert.equal(finishTicket(w, id).agent, "claude");
		});

	for (const other of ["another label", "no label"])
		test(`a Grok agent with ${other} is not shut by it: the ready ticket goes there [FOX-175 AC10]`, async () => {
			const { w, d, grok } = await two({ nova: {}, rho: {} });
			await grokLabel(d, "nova", grok.nova, "shared");
			if (other === "another label") await grokLabel(d, "rho", grok.rho, "own");
			await gateChat(
				d,
				"nova",
				grok.nova,
				limitError(iso(Date.now() + 3 * HOUR)),
			);
			await gateShut(d, "nova", grok.nova);
			const id = await finishReady(w, "one");
			await runningOn(w, id, "rho");
			assert.equal(finishTicket(w, id).agent, grok.rho);
			await waitFor(
				async () => (await grokRuns(grokHome(w, "rho", grok.rho))).length > 0,
				"the ticket's session runs on Grok",
				8000,
			);
		});

	for (const [what, text] of [
		[
			"free usage limit",
			"You’ve reached your free Grok Build usage limit for now. Get SuperGrok for much higher limits, or try again later: https://grok.com/supergrok?referrer=grok-build",
		],
		[
			"out of credits",
			'Internal error: {\\n  "message": "API error (status 402 Payment Required): personal-team-blocked:spending-limit: You have run out of credits",\\n  "http_status": 402\\n}',
		],
	])
		test(`a quota error with no reset time (${what}): the card says to retry in an hour, and no ticket starts there [FOX-175 AC10]`, async () => {
			const w = await finishWorld({ order: ["nova", "rho"] });
			const { d } = await grokRunner(w, "nova");
			await agentPut(w.http, "nova", "claude", { tickets: false });
			const agent = await grokAgent(w, d, "nova");
			const from = Date.now();
			await gateChat(d, "nova", agent, `FAIL ${text}`);
			await gateShut(d, "nova", agent);
			const to = Date.now();
			admin = await grokPage(w, "nova");
			await cardUsedUp(admin.page, "nova", agent, () =>
				[from, to].map((t) => resetText(t + HOUR)),
			);
			const id = await finishReady(w, "one");
			await finishHolds(
				() => finishTicket(w, id).status === "ready",
				"the ticket does not start",
			);
		});

	test("an ordinary chat cut off by a quota error says so, and nothing goes on by itself after the reset; the owner's next message does [FOX-175 AC11]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d } = await grokRunner(w, "nova", { quotaRerunMs: 200 });
		const agent = await grokAgent(w, d, "nova");
		const home = grokHome(w, "nova", agent);
		admin = await grokPage(w, "nova");
		const { page } = admin;
		const sid = await grokNewChat(page, agent, "hello");
		await grokReply(page, "echo: hello");
		await grokIdle(d, "nova", sid);
		await grokSend(page, limitError(iso(Date.now() + 8000)));
		await usedUpInChat(page);
		await gateShut(d, "nova", agent);
		await waitFor(
			() => quotaOk(d, agent),
			"the quota opens again at the reset",
			15_000,
		);
		await finishHolds(
			async () => (await grokRuns(home)).length === 2,
			"no run but the owner's two messages",
			1500,
		);
		await grokSend(page, "RECALL");
		await grokReply(page, /earlier: .*hello/);
	});

	test("a quota error the CLI hides behind its retry deadline (only its log has the 429) counts as one: the chat says so and the card shows the log's reset [FOX-175 AC11]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d } = await grokRunner(w, "nova");
		const agent = await grokAgent(w, d, "nova");
		admin = await grokPage(w, "nova");
		const { page } = admin;
		const at = iso(Date.now() + 3 * HOUR);
		await grokNewChat(page, agent, `HIDDENQUOTA ${at}`);
		await usedUpInChat(page);
		await cardUsedUp(page, "nova", agent, () => [resetText(Date.parse(at))]);
	});
});

/** The open chat has a line saying the quota is used up. */
const usedUpInChat = (page: Page) =>
	grokPane(page)
		.locator(".items")
		.getByText(/^(Error: )?Quota used up/)
		.first()
		.waitFor({ timeout: 8000 });

/** Whether NOVA's `agent` is open for work, as its status says. */
const quotaOk = (d: DeviceClient, agent: string) =>
	(
		agentViews(d, "nova")?.find((a) => a.id === agent) as
			| { quota?: { ok?: boolean } }
			| undefined
	)?.quota?.ok !== false;
