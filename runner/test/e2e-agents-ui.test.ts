/**
 * FOX-177 end to end, the page's half: each runner card in the Runner tab
 * lists its agents (`div.runner-agents`, one `section.runner-agent` each:
 * login, Log in) and has Add agent; Delete is in the card's Details and
 * Tickets / Chat in the ability matrix (FOX-224); New chat picks an agent
 * with Chat on. The NOVA and Rho world is
 * fixtures/finish-world.ts (only NOVA is started); the fresh-install test
 * has a hub.db and runner dirs of its own. Agent helpers: fixtures/agents.ts.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { dateTimeText, type Repo } from "@fox/shared";
import { migrateHub } from "../../hub/src/migrate.ts";
import { HUB_MIGRATIONS } from "../../hub/src/migrations.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { controlSocket } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import {
	type Ability,
	matrixBox,
	matrixOpen,
} from "./fixtures/ability-matrix.ts";
import { jwt } from "./fixtures/access.ts";
import {
	type AgentFakeConfig,
	agentAdd,
	agentAddButton,
	agentApi,
	agentCard,
	agentClaudeDir,
	agentDetails,
	agentFakeLogin,
	agentPage,
	agentPut,
	agentRecords,
	agentSection,
	agentSectionIds,
	agentShows,
	agentsListed,
	agentTab,
	agentToast,
	agentUpgrade,
	agentViews,
	agentWriteLogin,
} from "./fixtures/agents.ts";
import {
	type AdminPage,
	buildWeb,
	closeBrowser,
	webDirs,
} from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishDevice,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { startHub } from "./fixtures/hub.ts";
import { sessionDirs, sessionInitLine } from "./fixtures/reassign.ts";
import { button } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

const REL = "work/fox";
const DAY = 86_400_000;
const ACCOUNT_OLD = "00000000-0000-4000-8000-0000000000c1";
const ACCOUNT_A = "00000000-0000-4000-8000-0000000000c2";
const ACCOUNT_B = "00000000-0000-4000-8000-0000000000c3";
const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

let pages: AdminPage[] = [];
let stopFresh: (() => Promise<void>) | undefined;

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
	await stopFresh?.();
	stopFresh = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

describe("agents on the Runner tab and in New chat (FOX-177)", () => {
	test("old runner becomes one claude agent: after the upgrade NOVA's card lists exactly agent claude with the old login and email, Tickets on, Chat off [FOX-177 AC1]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const oldDir = join(w.dir, "nova-claude");
		const exp = Date.now() + 20 * DAY;
		await agentUpgrade(w, {
			dir: oldDir,
			account: ACCOUNT_OLD,
			email: "old@example.com",
			expiresAt: exp,
		});
		await finishRunner(w, "nova", { claudeConfigDir: oldDir });
		const page = await novaAgentsPage(w);
		const card = await agentCard(page, "nova");
		const one = agentSection(card, "claude");
		await one.waitFor({ timeout: 10_000 });
		assert.deepEqual(await agentSectionIds(card), ["claude"]);
		await agentShows(
			one.locator(".agent-login"),
			loginText("old@example.com", exp),
			"agent claude shows the old login",
		);
		await matrixOpen(page);
		const box = (name: Ability) => matrixBox(page, "nova/claude", name);
		assert.equal(await (await box("Tickets")).isChecked(), true, "Tickets on");
		assert.equal(await (await box("Chat")).isChecked(), false, "Chat off");
	});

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

	test("Delete in Details: refused in the toast while the agent has a session (its section stays); an agent with no work is deleted after the confirm, its section and dir gone [FOX-177 AC6]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		await novaLoggedIn(w, Date.now() + 20 * DAY);
		const d = await finishDevice(w);
		await waitFor(() => d.isOnline("nova"), "the device sees NOVA");
		const busy = await agentAdd(d, "nova");
		await agentWriteLogin(agentClaudeDir(w.paths.nova.stateDir, busy), {
			account: ACCOUNT_B,
		});
		await d.request<{ sessionId: string }, "session.create">(
			"session.create",
			{ cwd: REL, prompt: "FOX-177 busy agent", agent: busy } as never,
			"nova",
		);
		const idle = await agentAdd(d, "nova");
		await agentWriteLogin(agentClaudeDir(w.paths.nova.stateDir, idle), {
			account: "00000000-0000-4000-8000-0000000000c4",
		});
		const page = await novaAgentsPage(w);
		const card = await agentCard(page, "nova");
		const del = async (agent: string) => {
			const s = await agentDetails(page, "nova", agent);
			await s
				.getByRole("button", { name: "Delete", exact: true })
				.click({ timeout: 10_000 });
			await s
				.locator("fox-confirm button.danger:visible")
				.click({ timeout: 5000 });
		};
		await del(busy);
		await agentShows(agentToast(page), /session/i, "the refusal in the toast");
		assert.equal(await agentSection(card, busy).count(), 1, "busy agent stays");
		await del(idle);
		await waitFor(
			async () => (await agentSection(card, idle).count()) === 0,
			"the idle agent's section gone",
		);
		await assert.rejects(
			stat(join(w.paths.nova.stateDir, "agents", idle)),
			"its dir gone",
		);
		assert.ok(
			!(await agentRecords(w.paths.nova.stateDir))?.some((a) => a.id === idle),
			"gone from agents.json",
		);
		assert.deepEqual(await agentSectionIds(card), ["claude", busy]);
		assert.ok(agentViews(d, "nova")?.some((a) => a.id === busy));
	});

	test("a fresh install (new hub.db, new runner dirs, no runner-key.json): no error, no agent, and the card shows No agents yet with Add agent [FOX-177 AC7]", async () => {
		const dir = await mkdtemp(join(tmpdir(), "fox-e2e-agents-fresh-"));
		const repos: Repo[] = [{ name: "fox", path: REL }];
		const db = join(dir, "hub.db");
		const tickets = new TicketStore(db, undefined, repos);
		const runners = new RunnerStore(db);
		// main.ts runs the hub migrations at start; no old repos file here.
		const savedRepos = process.env.FOX_REPOS;
		process.env.FOX_REPOS = join(dir, "no-repos.json");
		try {
			const m = new DatabaseSync(db);
			try {
				migrateHub(m, HUB_MIGRATIONS, { snapshot: () => {} });
			} finally {
				m.close();
			}
		} finally {
			if (savedRepos === undefined) delete process.env.FOX_REPOS;
			else process.env.FOX_REPOS = savedRepos;
		}
		const web = await webDirs();
		await buildWeb(web);
		const hub = await startHub({
			web,
			tickets,
			runners,
			repos,
			scheduleMs: 100,
			offlineGraceMs: 0,
		});
		const paths = {
			configDir: join(dir, "runner-config"),
			stateDir: join(dir, "runner-state"),
		};
		await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
		await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
		const home = join(dir, "home");
		await mkdir(join(home, "work"), { recursive: true });
		const logs: string[] = [];
		const runner = new Runner({
			paths,
			repos,
			home,
			hubUrl: `${hub.base}/runner/ws`,
			hubHeaders: async () => ({
				"Cf-Access-Jwt-Assertion": await jwt(
					{ common_name: "runner.access" },
					"aud-runner",
				),
			}),
			claude: { bin: process.execPath, prefixArgs: [FAKE] },
			log: (m: string) => {
				logs.push(m);
				if (process.env.FOX_E2E_LOG) console.error(`[fresh] ${m}`);
			},
			selfCheckIntervalMs: 150,
			quotaProbeIdleMs: 3_600_000,
		});
		stopFresh = async () => {
			await runner.stop();
			hub.made.close();
			hub.server.close();
		};
		await runner.start();
		const pending = await waitFor(
			async () =>
				(
					await agentApi<{ pending: { pub: string }[] }>(
						hub.http,
						"GET",
						"/runners",
					)
				).json.pending[0],
			"the fresh runner waits for approval",
		);
		const ok = await agentApi(
			hub.http,
			"POST",
			`/runners/${encodeURIComponent(pending.pub)}/approve`,
			{ name: "Fresh" },
		);
		assert.equal(ok.status, 200, String(ok.json.error));
		const id = await waitFor(
			async () =>
				(
					await agentApi<{
						paired: { id: string; name: string; online: boolean }[];
					}>(hub.http, "GET", "/runners")
				).json.paired.find((r) => r.name === "Fresh" && r.online)?.id,
			"Fresh approved and online",
		);
		await waitFor(
			() => hub.relay.runnerState(id).autoStart !== undefined,
			"Fresh reported",
		);
		assert.deepEqual(
			(await agentRecords(paths.stateDir)) ?? [],
			[],
			"no agent on a fresh install",
		);
		assert.deepEqual(
			(await agentsListed(hub.http))?.[id],
			[],
			"the API lists no agent for Fresh",
		);
		const a = await agentPage(hub.http, controlSocket(paths));
		pages.push(a);
		const card = await agentCard(a.page, id);
		await card
			.getByText("No agents yet", { exact: true })
			.waitFor({ timeout: 5000 });
		await agentAddButton(card).waitFor({ timeout: 5000 });
		assert.equal(
			await agentSection(card, "claude").count(),
			0,
			"no agent claude",
		);
		assert.deepEqual(
			a.errors.filter((e) => e.startsWith("pageerror")),
			[],
			"no page error",
		);
		assert.deepEqual(
			logs.filter((l) => /migration/i.test(l) && /fail/i.test(l)),
			[],
			"no failed migration",
		);
	});
});
