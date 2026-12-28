/**
 * FOX-175 end to end: adding a Grok agent on a runner's card and its device
 * code login, and a runner without the Grok CLI. World:
 * fixtures/finish-world.ts; Grok helpers: fixtures/grok.ts.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import type { Locator, Page } from "playwright";
import { gateEmail } from "./fixtures/agent-gates.ts";
import {
	agentAddButton,
	agentCard,
	agentRecords,
	agentSection,
	agentSectionIds,
	agentShows,
	agentToast,
} from "./fixtures/agents.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import {
	grokApprove,
	grokHome,
	grokNewChat,
	grokPage,
	grokReply,
	grokRunner,
} from "./fixtures/grok.ts";
import { waitFor } from "./fixtures/util.ts";

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-grok-login-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

/** Add agent with Kind = grok on the card. */
async function addGrok(card: Locator) {
	const kind = card.getByRole("combobox", { name: "Kind" });
	await kind.waitFor({ timeout: 5000 });
	assert.equal(await kind.inputValue(), "claude", "claude is the default");
	await kind.selectOption("grok");
	await agentAddButton(card).click();
}

/** A page on NOVA's card and the section of a Grok agent added there. */
async function added(w: FinishWorld) {
	admin = await grokPage(w, "nova");
	const page: Page = admin.page;
	const card = await agentCard(page, "nova");
	await addGrok(card);
	const id = await waitFor(
		async () =>
			(await agentRecords(w.paths.nova.stateDir))?.find(
				(a) => a.kind === "grok",
			)?.id,
		"a Grok agent in agents.json",
		5000,
	);
	assert.match(id, /^grok-[0-9a-f]{6}$/);
	const section = agentSection(card, id);
	await agentShows(
		section.locator(".agent-login"),
		"Not logged in",
		"the new agent is not logged in",
	);
	return { page, card, id, section, home: grokHome(w, "nova", id) };
}

/** Log in on the section; its login flow with the link and the code shown. */
async function startLogin(section: Locator) {
	await section.getByRole("button", { name: "Log in", exact: true }).click();
	const flow = section.locator("div.login-flow");
	await flow.waitFor({ timeout: 5000 });
	await agentShows(flow.locator(".login-code"), "ABCD-EFGH", "the code");
	assert.equal(
		await flow.locator("a.login-url").getAttribute("href"),
		"https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH",
	);
	assert.equal(
		await flow.locator("input:visible").count(),
		0,
		"no box to paste a code into",
	);
	return flow;
}

describe("a Grok agent's login on the runner card (FOX-175)", () => {
	test("Add agent with Kind grok, Log in shows the link and the code; once approved the card says logged in and the login is in the agent's own dir [FOX-175 AC1]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		await grokRunner(w, "nova");
		const { section, card, home } = await added(w);
		const flow = await startLogin(section);
		assert.equal(existsSync(join(home, "auth.json")), false);
		await grokApprove(home, { user_id: "user-1", email: "grok@example.com" });
		await agentShows(
			section.locator(".agent-login"),
			/^Logged in\b.*grok@example\.com/,
			"the Grok agent is logged in",
		);
		await flow.waitFor({ state: "detached", timeout: 5000 });
		assert.match(await readFile(join(home, "auth.json"), "utf8"), /user-1/);
		assert.equal(
			existsSync(join(w.homes.nova, ".grok")),
			false,
			"nothing in the user's own ~/.grok",
		);
		await agentShows(
			agentSection(card, "claude").locator(".agent-login"),
			new RegExp(`^Logged in .*${gateEmail("1")}`),
			"the claude agent is still logged in",
		);
	});

	test("a cancelled login leaves the agent logged out, and the next one works [FOX-175 AC1]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		await grokRunner(w, "nova");
		const { section, home } = await added(w);
		const flow = await startLogin(section);
		await flow.getByRole("button", { name: "Cancel", exact: true }).click();
		await flow.waitFor({ state: "detached", timeout: 5000 });
		await agentShows(
			section.locator(".agent-login"),
			"Not logged in",
			"still logged out",
		);
		await startLogin(section);
		await grokApprove(home, {});
		await agentShows(
			section.locator(".agent-login"),
			/^Logged in\b/,
			"logged in, though the login names no account",
		);
	});

	test("without the Grok CLI, adding one says it is not installed and adds nothing; the claude agent stays logged in and still chats [FOX-175 AC2]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		await grokRunner(w, "nova", { grok: join(w.dir, "no-such-grok") });
		admin = await grokPage(w, "nova");
		const { page } = admin;
		const card = await agentCard(page, "nova");
		await addGrok(card);
		await agentShows(
			agentToast(page),
			/Grok CLI is not installed/,
			"the toast says why",
		);
		assert.deepEqual(await agentSectionIds(card), ["claude"]);
		assert.deepEqual(
			(await agentRecords(w.paths.nova.stateDir))?.map((a) => a.id),
			["claude"],
		);
		await agentShows(
			agentSection(card, "claude").locator(".agent-login"),
			/^Logged in\b/,
			"the claude agent is still logged in",
		);
		await page.keyboard.press("Escape");
		await grokNewChat(page, "claude", "still here");
		await grokReply(page, "echo: still here");
	});
});
