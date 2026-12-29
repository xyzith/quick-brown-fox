/**
 * FOX-177 helpers: a runner's agents (one claude login each). An agent is
 * `{id, kind: "claude"}` in `<stateDir>/agents.json` (add order); one the
 * owner added keeps its claude config dir at `<stateDir>/agents/<id>/claude`.
 * The browser commands are signed `agent.add` / `agent.delete`; the hub
 * keeps each agent's caps (`PUT /admin/api/runners/:id/agents/:agent`).
 * Shared by `runner/test/e2e-agents.test.ts` and `runner/test/e2e-agents-ui.test.ts`.
 */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Ack, RunnerId } from "@fox/shared";
import type { Locator, Page } from "playwright";
import { migrateHub } from "../../../hub/src/migrate.ts";
import { HUB_MIGRATIONS } from "../../../hub/src/migrations.ts";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { ownerHeaders } from "./access.ts";
import {
	type AdminPage,
	openAdmin,
	pairInPage,
	runnerDetails,
} from "./browser.ts";
import {
	type FinishWorld,
	finishDevice,
	finishHubReboot,
} from "./finish-world.ts";
import { sessionInit } from "./hub.ts";
import { ranOnReady } from "./reassign.ts";
import { waitFor } from "./util.ts";

/** What one agent takes (FOX-177; default all on). */
export interface AgentCaps {
	tickets: boolean;
	chat: boolean;
	/** Takes art tickets (FOX-176), whatever `tickets` says; off by default. */
	art?: boolean;
	/** Draws for art tickets (FOX-217); off by default. */
	draw?: boolean;
}
/** One line of `<stateDir>/agents.json`. */
export interface AgentRecord {
	id: string;
	kind: string;
}
/** An agent as `GET /admin/api/runners` lists it under `agents[runner]`. */
export interface AgentListed extends AgentRecord {
	caps: AgentCaps;
}
/** An agent in the `{t:"runner"}` frame's RunnerView (`agents`). */
export interface AgentViewSeen extends AgentListed {
	claude?: {
		loggedIn?: boolean;
		plan?: string;
		email?: string;
		account?: string;
	};
}
/** What fake claude's init line says about its config dir. */
export interface AgentFakeConfig {
	configDir: string | null;
	account: string | null;
}

/** `<stateDir>/agents.json`, or undefined while there is none. */
export async function agentRecords(
	stateDir: string,
): Promise<AgentRecord[] | undefined> {
	const raw = await readFile(join(stateDir, "agents.json"), "utf8").catch(
		() => undefined,
	);
	return raw === undefined ? undefined : (JSON.parse(raw) as AgentRecord[]);
}

/** An added agent's claude config dir. */
export const agentClaudeDir = (stateDir: string, id: string) =>
	join(stateDir, "agents", id, "claude");

/** The signed `agent.add {kind: "claude"}` to `runner`; the new agent's id. */
export async function agentAdd(d: DeviceClient, runner: RunnerId) {
	const a = await d.command(
		"agent.add" as never,
		{ kind: "claude" } as never,
		5000,
		runner,
	);
	assert.equal(a.ok, true, `agent.add on ${runner}: ${a.error}`);
	const id = (a.result as { agent?: unknown } | undefined)?.agent;
	assert.equal(
		typeof id,
		"string",
		`agent.add's result: ${JSON.stringify(a.result)}`,
	);
	return id as string;
}

/** The signed `agent.delete {agent}` to `runner`, its ack as it came. */
export const agentDelete = (
	d: DeviceClient,
	runner: RunnerId,
	agent: string,
): Promise<Ack> =>
	d.command("agent.delete" as never, { agent } as never, 5000, runner);

/** An owner call to /admin/api on `http` (writes carry X-Fox). */
export async function agentApi<T = unknown>(
	http: string,
	method: string,
	path: string,
	body?: unknown,
): Promise<{ status: number; json: T & { error?: string } }> {
	const res = await fetch(`${http}/admin/api${path}`, {
		method,
		headers: {
			...(await ownerHeaders()),
			...(method !== "GET" && {
				"X-Fox": "1",
				"Content-Type": "application/json",
			}),
		},
		...(body !== undefined && { body: JSON.stringify(body) }),
	});
	const text = await res.text();
	let json: T & { error?: string };
	try {
		json = JSON.parse(text);
	} catch {
		json = { error: text } as T & { error?: string };
	}
	return { status: res.status, json };
}

/** The owner sets an agent's caps; asserts a 200. */
export async function agentPut(
	http: string,
	runner: RunnerId,
	agent: string,
	body: Partial<AgentCaps>,
) {
	const r = await agentApi(
		http,
		"PUT",
		`/runners/${runner}/agents/${agent}`,
		body,
	);
	assert.equal(
		r.status,
		200,
		`PUT /admin/api/runners/${runner}/agents/${agent}: ${r.json.error ?? JSON.stringify(r.json)}`,
	);
	return r.json;
}

/** `GET /admin/api/runners`'s `agents` (undefined while it has none). */
export async function agentsListed(http: string) {
	const r = await agentApi<{ agents?: Record<string, AgentListed[]> }>(
		http,
		"GET",
		"/runners",
	);
	assert.equal(r.status, 200);
	return r.json.agents;
}

/** The agents the device's runner frame shows for `runner`. */
export const agentViews = (d: DeviceClient, runner: RunnerId) =>
	(d.runner(runner) as { agents?: AgentViewSeen[] } | undefined)?.agents;

/** A claude login in config dir `dir` as fake claude reads it. */
export async function agentWriteLogin(
	dir: string,
	o: { account: string; email?: string; expiresAt?: number },
) {
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, ".credentials.json"),
		JSON.stringify({
			claudeAiOauth: {
				accessToken: "fake-access",
				refreshToken: "fake-refresh",
				expiresAt: Date.now() + 8 * 3_600_000,
				...(o.expiresAt !== undefined && {
					refreshTokenExpiresAt: o.expiresAt,
				}),
				subscriptionType: "max",
				accountUuid: o.account,
			},
		}),
		{ mode: 0o600 },
	);
	if (o.email)
		await writeFile(
			join(dir, ".claude.json"),
			JSON.stringify({
				oauthAccount: { accountUuid: o.account, emailAddress: o.email },
			}),
			{ mode: 0o600 },
		);
}

/** What fake claude's `auth login` in `dir` logs in as (code GOOD#CODE). */
export async function agentFakeLogin(
	dir: string,
	o: { account: string; email: string; expiresAt: number },
) {
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, ".fake-login-account"), o.account);
	await writeFile(join(dir, ".fake-login-email"), o.email);
	await writeFile(join(dir, ".fake-login-expires"), String(o.expiresAt));
}

/** What a session's claude saw of its config dir (fake claude's init line). */
export async function agentSessionConfig(d: DeviceClient, sessionId: string) {
	const init = await sessionInit<{ fakeConfig?: AgentFakeConfig }>(
		d,
		sessionId,
	);
	assert.ok(init.fakeConfig, `the init line of ${sessionId}`);
	return init.fakeConfig;
}

/** A page on `http` paired with the runner on `socket` (`runner` picked). */
export async function agentPage(
	http: string,
	socket: string,
	runner?: string,
	o: { timezoneId?: string } = {},
): Promise<AdminPage> {
	const a = await openAdmin(http, ownerHeaders, o);
	await pairInPage(a.page, socket, "Playwright", runner);
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	return a;
}

/** Opens tab `name` (its icon button's accessible name). */
export const agentTab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true }).click();

/** A runner's card in the Runners tab; its agents' sections are on its face. */
export async function agentCard(page: Page, runner: string): Promise<Locator> {
	await agentTab(page, "Runners");
	const card = page.locator(
		`fox-app main > fox-runners article.runner-card[data-runner="${runner}"]`,
	);
	await card.waitFor({ timeout: 10_000 });
	return card;
}

/** One agent's section on a card from agentCard. */
export const agentSection = (card: Locator, agent: string) =>
	card.locator(`div.runner-agents section.runner-agent[data-agent="${agent}"]`);

/**
 * One agent's section in its runner's Details (FOX-224: stop thresholds,
 * 5-hour total, account label, Delete), opened if it is not, another runner's
 * closed first. The dialog is modal: `detailsClose` before using the rest of
 * the page.
 */
export async function agentDetails(page: Page, runner: string, agent: string) {
	const dialog = page.locator(
		`article.runner-card[data-runner="${runner}"] dialog.runner-dialog`,
	);
	if (!(await dialog.isVisible())) {
		await detailsClose(page);
		await runnerDetails(await agentCard(page, runner));
	}
	const s = dialog.locator(`section.agent-details[data-agent="${agent}"]`);
	await s.waitFor({ timeout: 10_000 });
	return s;
}

/** The one Save of the Details dialog that `part` is in (FOX-303). */
export const detailsSave = (part: Locator) =>
	part
		.locator("xpath=ancestor-or-self::dialog[1]")
		.getByRole("button", { name: "Save", exact: true });

/** Closes a runner's Details, if one is open. */
export async function detailsClose(page: Page) {
	const open = page.locator("dialog.runner-dialog:visible");
	if (!(await open.count())) return;
	await page.keyboard.press("Escape");
	await waitFor(async () => !(await open.count()), "Details closed", 5000);
}

/** The ids of the agent sections on a card, in the order shown. */
export const agentSectionIds = (card: Locator) =>
	card
		.locator("div.runner-agents section.runner-agent")
		.evaluateAll((ss) => ss.map((s) => (s as HTMLElement).dataset.agent ?? ""));

/** The card's "Add agent" button. */
export const agentAddButton = (card: Locator) =>
	card.getByRole("button", { name: "Add agent", exact: true }).first();

const flatText = async (l: Locator) =>
	((await l.textContent({ timeout: 1000 }).catch(() => "")) ?? "")
		.replace(/\s+/g, " ")
		.trim();

/** `l`'s text (spaces folded) matches `want` within `ms`. */
export const agentShows = (
	l: Locator,
	want: RegExp | string,
	what: string,
	ms = 5000,
) =>
	waitFor(
		async () => {
			const t = await flatText(l);
			return typeof want === "string" ? t === want : want.test(t);
		},
		what,
		ms,
	).catch(async (e: Error) => {
		throw new Error(`${e.message}; shows ${JSON.stringify(await flatText(l))}`);
	});

/** The Runner tab's toast text. */
export const agentToast = (page: Page) =>
	page.locator("fox-app main > fox-runners fox-toast .text");

/** `f` on `w`'s hub.db, opened for it and closed after. */
export function onHubDb<T>(w: FinishWorld, f: (db: DatabaseSync) => T): T {
	const db = new DatabaseSync(join(w.dir, "hub.db"));
	try {
		return f(db);
	} finally {
		db.close();
	}
}

/**
 * Upgrades `w`'s hub.db (hub stopped) as an old one is: `seed` writes what
 * the old hub left, the migrations in `before` are recorded as done, then
 * the hub's migrations run.
 */
export function hubMigrateFrom(
	w: FinishWorld,
	before: readonly string[],
	seed?: (db: DatabaseSync) => void,
) {
	onHubDb(w, (db) => {
		seed?.(db);
		db.exec(
			"CREATE TABLE IF NOT EXISTS migrations (id TEXT PRIMARY KEY, at TEXT NOT NULL)",
		);
		for (const m of before)
			db.prepare("INSERT OR IGNORE INTO migrations (id, at) VALUES (?, ?)").run(
				m,
				"2026-03-01T00:00:00.000Z",
			);
		migrateHub(db, HUB_MIGRATIONS, { snapshot: () => {} });
	});
}

/** The hub migrations every hub.db had run before FOX-177 (frozen here). */
const BEFORE_AGENTS = [
	"0001-ticket-images",
	"0003-planner-context",
	"0004-repos-json",
];

/**
 * Makes `w` (finishWorld, runners not started yet; NOVA's runner-key.json is
 * there, no agents.json) the state a runner and hub from before FOX-177
 * leave: NOVA's old claude login in `o.dir`, NOVA's Chat off and limit 2
 * in hub.db, and a ready ticket that ran on NOVA. Then the hub restarts on
 * that hub.db with the new hub migrations run (the frozen ones recorded as
 * done, as an old hub.db has them). Returns the ticket's id.
 */
export async function agentUpgrade(
	w: FinishWorld,
	o: { dir: string; account: string; email: string; expiresAt: number },
) {
	await agentWriteLogin(o.dir, o);
	w.runners.setCaps("nova", { chat: false });
	w.relay.setLimits({ nova: 2 });
	const d = await finishDevice(w);
	const { id } = await ranOnReady(w, d.key, "nova", "升級前跑過的工單");
	d.close();
	w.device = undefined;
	await finishHubReboot(w, async () => hubMigrateFrom(w, BEFORE_AGENTS));
	return id;
}
