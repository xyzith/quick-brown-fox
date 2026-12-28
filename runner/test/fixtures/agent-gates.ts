/**
 * FOX-178's world: NOVA and Rho (finish-world.ts) with a given list of agents,
 * each logged in to a given account, and the assumed surface of the agent
 * order across runners (one place to adjust it).
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import type { RunnerId, Ticket } from "@fox/shared";
import type { Page } from "playwright";
import type { DeviceClient } from "../../src/devtools/device.ts";
import type { Runner } from "../../src/runner.ts";
import {
	type AgentFakeConfig,
	agentAdd,
	agentApi,
	agentClaudeDir,
	agentPut,
	agentTab,
	agentViews,
	agentWriteLogin,
} from "./agents.ts";
import {
	type FinishWorld,
	finishDevice,
	finishRunner,
	finishTicket,
} from "./finish-world.ts";
import { runningOn, sessionOut } from "./reassign.ts";
import { waitFor } from "./util.ts";

/** One place in the order: an agent of a runner. */
export interface GatePlace {
	runner: string;
	agent: string;
}

/** The assumed surface: GET /admin/api/runners carries `agentOrder: GatePlace[]`. */
export async function gateOrder(http: string) {
	const r = await agentApi<{ agentOrder?: GatePlace[] }>(
		http,
		"GET",
		"/runners",
	);
	assert.ok(r.json.agentOrder, "GET /admin/api/runners carries agentOrder");
	return r.json.agentOrder.map((p) => `${p.runner}/${p.agent}`);
}

/** The Runner tab's agent order: focusable rows, moved with ArrowUp / ArrowDown. */
const orderRows = (page: Page) =>
	page.locator(
		"fox-app main > fox-runners ol.agent-order > li[data-runner][data-agent]",
	);

/** The order the Runner tab shows, as "runner/agent". */
export const gateOrderShown = (page: Page) =>
	orderRows(page).evaluateAll((ls) =>
		ls.map((l) => {
			const { runner, agent } = (l as HTMLElement).dataset;
			return `${runner}/${agent}`;
		}),
	);

/** Opens the Runner tab with its agent order in view. */
export async function gateOrderOpen(page: Page) {
	await agentTab(page, "Runners");
	await orderRows(page)
		.first()
		.waitFor({ timeout: 10_000 })
		.catch(() => assert.fail("the Runner tab shows the agent order"));
}

/** Moves an agent's row by keyboard, `by` places (negative = up). */
export async function gateOrderMove(page: Page, p: GatePlace, by: number) {
	const row = page.locator(
		`fox-app main > fox-runners ol.agent-order > li[data-runner="${p.runner}"][data-agent="${p.agent}"]`,
	);
	for (let i = 0; i < Math.abs(by); i++) {
		const was = (await gateOrderShown(page)).join();
		await row.focus();
		await page.keyboard.press(by < 0 ? "ArrowUp" : "ArrowDown");
		await waitFor(
			async () => (await gateOrderShown(page)).join() !== was,
			`${p.runner}/${p.agent} moved`,
			5000,
		);
	}
}

/** An agent of the world: its id and its claude config dir. */
export interface GateAgent {
	id: string;
	dir: string;
}

/** The login's email of an account made with gateAccount. */
export const gateEmail = (account: string) =>
	`acct-${account.at(-1)}@example.com`;

/** A made-up account uuid per hex digit. */
export const gateAccount = (digit: string) =>
	`00000000-0000-4000-8000-0000000000d${digit}`;

/**
 * Starts `role` with one agent per account: the first is `claude`, the rest
 * are added from the device, in that order; all take tickets and chats.
 */
export async function gateRunner(
	w: FinishWorld,
	role: RunnerId,
	accounts: string[],
	o: Partial<ConstructorParameters<typeof Runner>[0]> = {},
): Promise<{ d: DeviceClient; agents: GateAgent[] }> {
	const first = join(w.dir, `${role}-claude`);
	const login = (dir: string, account: string) =>
		agentWriteLogin(dir, { account, email: gateEmail(account) });
	await login(first, accounts[0]);
	await finishRunner(w, role, { claudeConfigDir: first, ...o });
	const d = w.device ?? (await finishDevice(w));
	await waitFor(() => d.runner(role)?.online, `the device sees ${role}`);
	const agents: GateAgent[] = [{ id: "claude", dir: first }];
	for (const account of accounts.slice(1)) {
		const id = await agentAdd(d, role);
		const dir = agentClaudeDir(w.paths[role].stateDir, id);
		await login(dir, account);
		agents.push({ id, dir });
	}
	for (const a of agents) {
		await waitFor(
			() =>
				agentViews(d, role)?.find((v) => v.id === a.id)?.claude?.loggedIn ===
				true,
			`${role}/${a.id} logged in`,
		);
		await agentPut(w.http, role, a.id, { chat: true });
	}
	return { d, agents };
}

/** A chat on `role`'s `agent` whose message is `prompt`; its session id. */
export async function gateChat(
	d: DeviceClient,
	role: RunnerId,
	agent: string,
	prompt: string,
) {
	const r = (await d.request(
		"session.create",
		{ cwd: "work/fox", prompt, agent } as never,
		role,
	)) as { sessionId: string };
	return r.sessionId;
}

/** Whether the hub counts `role`'s `agent` quota as shut. */
export const gateShut = (d: DeviceClient, role: RunnerId, agent: string) =>
	waitFor(() => {
		const v = agentViews(d, role)?.find((a) => a.id === agent) as
			| { quota?: { ok?: boolean } }
			| undefined;
		return v?.quota?.ok === false;
	}, `${role}/${agent}'s quota shut`);

/** The config dirs claude ran with in a session, one per claude process. */
export async function gateDirs(w: FinishWorld, role: RunnerId, sid: string) {
	return (await sessionOut(w, role, sid))
		.split("\n")
		.filter((l) => l.includes('"fakeConfig"'))
		.map((l) => {
			const c = (JSON.parse(l) as { fakeConfig?: AgentFakeConfig }).fakeConfig;
			return c?.configDir;
		});
}

/** Ticket `id` runs on `role` with `agent`: its record and its claude's login dir. */
export async function gateRunsOn(
	w: FinishWorld,
	id: number,
	role: RunnerId,
	agent: GateAgent,
) {
	const sid = await runningOn(w, id, role);
	assert.equal(
		(finishTicket(w, id) as Ticket & { agent?: string }).agent,
		agent.id,
		`ticket ${id}'s agent`,
	);
	const dirs = await waitFor(async () => {
		const ds = await gateDirs(w, role, sid);
		return ds.length > 0 && ds;
	}, `claude of ticket ${id} up`);
	assert.equal((dirs as string[])[0], agent.dir, `ticket ${id}'s login dir`);
	return sid;
}
