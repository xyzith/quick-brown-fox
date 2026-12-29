/**
 * FOX-177 end to end, the page's half: each runner card in the Runner tab
 * lists its agents (`div.runner-agents`, one `section.runner-agent` each:
 * login, Log in) and has Add agent; New chat picks an agent with Chat on.
 * The NOVA and Rho world is fixtures/finish-world.ts (only NOVA is started).
 * Agent helpers: fixtures/agents.ts.
 */

import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { dateTimeText } from "@fox/shared";
import { controlSocket } from "../src/paths.ts";
import {
	type AgentFakeConfig,
	agentAdd,
	agentAddButton,
	agentCard,
	agentClaudeDir,
	agentFakeLogin,
	agentPage,
	agentPut,
	agentRecords,
	agentSection,
	agentSectionIds,
	agentShows,
	agentTab,
	agentWriteLogin,
} from "./fixtures/agents.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishDevice,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { sessionDirs, sessionInitLine } from "./fixtures/reassign.ts";
import { button } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

const DAY = 86_400_000;
const ACCOUNT_A = "00000000-0000-4000-8000-0000000000c2";
const ACCOUNT_B = "00000000-0000-4000-8000-0000000000c3";

let pages: AdminPage[] = [];

/** What the card says for a login until `ms` (the runner card's wording). */
const loginText = (email: string, ms: number) =>
	`Logged in · max · ${email} · until ${dateTimeText(new Date(ms).toISOString())}`;

/** A page paired with NOVA. */
async function novaAgentsPage(w: FinishWorld) {
	const a = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
	pages.push(a);
	return a.page;
}

/** NOVA started with agent claude logged in on `<dir>/nova-claude`. */
async function novaLoggedIn(w: FinishWorld, expiresAt: number) {
	const dirA = join(w.dir, "nova-claude");
	await agentWriteLogin(dirA, {
		account: ACCOUNT_A,
		email: "a@example.com",
		expiresAt,
	});
	await finishRunner(w, "nova", { claudeConfigDir: dirA });
	return dirA;
}

before(() => finishSetup("fox-e2e-agents-ui-", { web: true }));
afterEach(async () => {
	for (const a of pages) await a.context.close().catch(() => {});
	pages = [];
	await finishTeardown();
});
after(() => closeBrowser());

describe("agents on the Runner tab and in New chat (FOX-177)", () => {
	test("Add agent plus a web login with the code: two sections, each with its own login and email; the new agent's credentials are in <stateDir>/agents/<id>/claude and the first agent's dir is untouched [FOX-177 AC2]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const expA = Date.now() + 20 * DAY;
		const dirA = await novaLoggedIn(w, expA);
		const credsA = await readFile(join(dirA, ".credentials.json"), "utf8");
		const page = await novaAgentsPage(w);
		const card = await agentCard(page, "nova");
		await agentSection(card, "claude").waitFor({ timeout: 10_000 });
		await agentAddButton(card).click({ timeout: 5000 });
		const id = await waitFor(
			async () =>
				(await agentRecords(w.paths.nova.stateDir))?.find(
					(a) => a.id !== "claude",
				)?.id,
			"a second agent in agents.json",
		);
		const dirB = agentClaudeDir(w.paths.nova.stateDir, id);
		const expB = Date.now() + 25 * DAY;
		await agentFakeLogin(dirB, {
			account: ACCOUNT_B,
			email: "b@example.com",
			expiresAt: expB,
		});
		const second = agentSection(card, id);
		await second.waitFor({ timeout: 10_000 });
		assert.deepEqual(await agentSectionIds(card), ["claude", id]);
		await agentShows(
			second.locator(".agent-login"),
			"Not logged in",
			"new agent not logged in",
		);
		await second.getByRole("button", { name: "Log in", exact: true }).click();
		const flow = second.locator("div.login-flow");
		await flow.waitFor({ timeout: 5000 });
		await flow.locator("input[name=code]").fill("GOOD#CODE");
		await button(flow, "Submit code").click();
		await agentShows(
			second.locator(".agent-login"),
			loginText("b@example.com", expB),
			"the new agent logged in as b",
		);
		await agentShows(
			agentSection(card, "claude").locator(".agent-login"),
			loginText("a@example.com", expA),
			"agent claude still a",
		);
		await stat(join(dirB, ".credentials.json"));
		assert.equal(
			await readFile(join(dirA, ".credentials.json"), "utf8"),
			credsA,
			"the first agent's credentials untouched",
		);
		await assert.rejects(
			stat(join(dirA, ".fake-login-log")),
			"no login ran in the first agent's dir",
		);
	});

	test("Chat off on agent claude: New chat's Agent select lists only the other agent, and a chat started from the page runs with that agent's config dir [FOX-177 AC3]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		await novaLoggedIn(w, Date.now() + 20 * DAY);
		const d = await finishDevice(w);
		await waitFor(() => d.isOnline("nova"), "the device sees NOVA");
		const b = await agentAdd(d, "nova");
		const dirB = agentClaudeDir(w.paths.nova.stateDir, b);
		await agentWriteLogin(dirB, { account: ACCOUNT_B, email: "b@example.com" });
		await agentPut(w.http, "nova", "claude", { chat: false });
		const page = await novaAgentsPage(w);
		await agentTab(page, "Chat");
		const chat = page.locator("fox-app main > fox-chat");
		await chat.getByRole("button", { name: "+ New chat" }).click();
		const form = chat.locator("section.pane.new");
		await form.getByRole("heading", { name: "New chat" }).waitFor();
		const runnerSel = form.locator("select[name=runner]");
		await runnerSel
			.locator('option[value="nova"]')
			.waitFor({ state: "attached" });
		await runnerSel.selectOption("nova");
		// The label's name includes the chosen option ("Agent Auto (first agent)").
		const agentSel = form.getByLabel("Agent");
		await agentSel
			.locator(`option[value="${b}"]`)
			.waitFor({ state: "attached", timeout: 5000 });
		const opts = await agentSel
			.locator("option")
			.evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
		assert.ok(
			!opts.includes("claude"),
			`no agent claude: ${JSON.stringify(opts)}`,
		);
		await form.getByLabel("Prompt").fill("FOX-177 chat on agent b");
		await button(form, "Start plain chat").click();
		const sid = await waitFor(
			async () => (await sessionDirs(w, "nova"))[0],
			"the new chat on NOVA",
		);
		const init = (await sessionInitLine(w, "nova", sid)) as unknown as {
			fakeConfig?: AgentFakeConfig;
		};
		assert.equal(init.fakeConfig?.configDir, dirB, "the chat ran on agent b");
	});
});
