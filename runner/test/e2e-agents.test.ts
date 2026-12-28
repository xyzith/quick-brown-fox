/**
 * FOX-177 end to end, the protocol half: a runner holds agents (one claude
 * login each, in add order). An upgraded runner becomes one agent `claude`
 * on its old config dir; the scheduler takes the first runner in the order,
 * then its first agent that can take the ticket; an agent with work cannot
 * be deleted. The NOVA and Rho world is fixtures/finish-world.ts (only NOVA
 * is started); agent helpers are fixtures/agents.ts. The page's half is
 * runner/test/e2e-agents-ui.test.ts.
 */

import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import type { RunnerId, Ticket } from "@fox/shared";
import {
	type AgentFakeConfig,
	agentAdd,
	agentApi,
	agentClaudeDir,
	agentDelete,
	agentPut,
	agentRecords,
	agentSessionConfig,
	agentsListed,
	agentUpgrade,
	agentViews,
	agentWriteLogin,
} from "./fixtures/agents.ts";
import {
	type FinishWorld,
	finishDevice,
	finishHolds,
	finishReady,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import {
	autoStart,
	runningOn,
	sessionDirs,
	sessionInitLine,
} from "./fixtures/reassign.ts";
import { tamperTicket, waitFor } from "./fixtures/util.ts";

const REL = "work/fox";
const DAY = 86_400_000;
const ACCOUNT_OLD = "00000000-0000-4000-8000-0000000000a1";
const ACCOUNT_A = "00000000-0000-4000-8000-0000000000a2";
const ACCOUNT_B = "00000000-0000-4000-8000-0000000000b2";

/** The ticket's agent (FOX-177's new field). */
const agentOf = (w: FinishWorld, id: number) =>
	(finishTicket(w, id) as Ticket & { agent?: string }).agent;

/** The config dir the ticket session's claude ran with (fake claude's init line). */
async function ticketConfigDir(w: FinishWorld, role: RunnerId, sid: string) {
	const init = (await sessionInitLine(w, role, sid)) as unknown as {
		fakeConfig?: AgentFakeConfig;
	};
	assert.ok(init.fakeConfig, `fakeConfig in the init line of ${sid}`);
	return init.fakeConfig.configDir;
}

/**
 * NOVA with two agents logged in as two accounts: `claude` on `dirA`
 * (its claudeConfigDir) and one added from the device. Limit 3.
 */
async function novaWithTwo(w: FinishWorld) {
	w.relay.setLimits({ nova: 3 });
	const dirA = join(w.dir, "nova-claude");
	await agentWriteLogin(dirA, { account: ACCOUNT_A, email: "a@example.com" });
	await finishRunner(w, "nova", { claudeConfigDir: dirA });
	const d = await finishDevice(w);
	await waitFor(() => d.isOnline("nova"), "the device sees NOVA");
	const b = await agentAdd(d, "nova");
	const dirB = agentClaudeDir(w.paths.nova.stateDir, b);
	await agentWriteLogin(dirB, { account: ACCOUNT_B, email: "b@example.com" });
	await waitFor(
		() =>
			agentViews(d, "nova")?.find((a) => a.id === b)?.claude?.loggedIn === true,
		"the new agent logged in",
	);
	return { d, b, dirA, dirB };
}

before(() => finishSetup("fox-e2e-agents-"));
afterEach(() => finishTeardown());

describe("a runner's agents (FOX-177)", () => {
	test("old runner becomes one claude agent: an upgraded state dir (runner-key.json, no agents.json) gets exactly agent claude on the old config dir with its login and Chat off; limits and order kept; its ready ticket starts there with ticket.agent claude [FOX-177 AC1]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const oldDir = join(w.dir, "nova-claude");
		const id = await agentUpgrade(w, {
			dir: oldDir,
			account: ACCOUNT_OLD,
			email: "old@example.com",
			expiresAt: Date.now() + 20 * DAY,
		});
		await finishRunner(w, "nova", { claudeConfigDir: oldDir });
		assert.deepEqual(
			await agentRecords(w.paths.nova.stateDir),
			[{ id: "claude", kind: "claude" }],
			"agents.json: one agent claude",
		);
		const listed = await agentsListed(w.http);
		assert.deepEqual(
			listed?.nova,
			[
				{
					id: "claude",
					kind: "claude",
					caps: { tickets: true, chat: false, art: false, draw: false },
				},
			],
			"the API lists agent claude with the runner's old caps",
		);
		const all = await agentApi<{
			order: string[];
			limits: Record<string, number>;
		}>(w.http, "GET", "/runners");
		assert.deepEqual(all.json.order.slice(0, 2), ["nova", "rho"], "order kept");
		assert.equal(all.json.limits.nova, 2, "limit kept");
		const d = await finishDevice(w);
		await waitFor(
			() => agentViews(d, "nova")?.[0]?.claude?.email === "old@example.com",
			"the runner frame shows agent claude logged in as the old account",
		);
		assert.deepEqual(
			agentViews(d, "nova")?.map((a) => a.id),
			["claude"],
		);
		const sid = await waitFor(() => {
			const t = finishTicket(w, id);
			const s = t.sessions.at(-1);
			return (
				t.status === "running" &&
				t.ranOn === "nova" &&
				s !== `nova-old-${id}` &&
				s
			);
		}, "the old ticket running on NOVA in a new session");
		assert.equal(await ticketConfigDir(w, "nova", sid), oldDir);
		assert.equal(agentOf(w, id), "claude", "ticket.agent");
	});

	test("two agents with different accounts: a ready ticket goes to the first agent (its config dir, ticket.agent claude); with the first agent's Tickets off the next one goes to the second [FOX-177 AC4]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { b, dirA, dirB } = await novaWithTwo(w);
		const first = await finishReady(w, "給第一個 agent");
		const s1 = await runningOn(w, first, "nova");
		assert.equal(await ticketConfigDir(w, "nova", s1), dirA);
		assert.equal(agentOf(w, first), "claude");
		await agentPut(w.http, "nova", "claude", { tickets: false });
		const second = await finishReady(w, "給第二個 agent");
		const s2 = await runningOn(w, second, "nova");
		assert.equal(await ticketConfigDir(w, "nova", s2), dirB);
		assert.equal(agentOf(w, second), b);
	});

	test("the runner's auto-start and an agent's Tickets: with the runner's auto-start off no agent takes a ready ticket; runner on and the first agent's Tickets off, it goes to the second agent [FOX-177 AC5]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d, b, dirB } = await novaWithTwo(w);
		await autoStart(w, d, "nova", false);
		const id = await finishReady(w, "兩層自動開工");
		await finishHolds(
			() => finishTicket(w, id).status === "ready",
			"no agent takes it while the runner's auto-start is off",
			1500,
		);
		assert.deepEqual(await sessionDirs(w, "nova"), [], "no session on NOVA");
		await agentPut(w.http, "nova", "claude", { tickets: false });
		await autoStart(w, d, "nova", true);
		const sid = await runningOn(w, id, "nova");
		assert.equal(agentOf(w, id), b, "ticket.agent is the second agent");
		assert.equal(await ticketConfigDir(w, "nova", sid), dirB);
	});

	test("deleting an agent: refused while it has a session or an unfinished ticket on this runner; an agent with neither is deleted, its dir gone and the runner frame and API drop it [FOX-177 AC6]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d, b, dirB } = await novaWithTwo(w);
		await autoStart(w, d, "nova", false);
		const stateDir = w.paths.nova.stateDir;

		// A session on agent b.
		const { sessionId } = await d.request<
			{ sessionId: string },
			"session.create"
		>(
			"session.create",
			{ cwd: REL, prompt: "FOX-177 on agent b", agent: b } as never,
			"nova",
		);
		assert.equal((await agentSessionConfig(d, sessionId)).configDir, dirB);
		const withSession = await agentDelete(d, "nova", b);
		assert.equal(withSession.ok, false, "refused while it has a session");
		assert.match(withSession.error ?? "", /session/i);
		assert.ok(
			(await agentRecords(stateDir))?.some((a) => a.id === b),
			"b still listed",
		);
		await stat(dirB);

		// An unfinished ticket on agent c.
		const c = await agentAdd(d, "nova");
		const t = await finishReady(w, "agent c 的工單");
		tamperTicket(join(w.dir, "hub.db"), t, (x) => {
			x.ranOn = "nova";
			(x as Ticket & { agent?: string }).agent = c;
		});
		const withTicket = await agentDelete(d, "nova", c);
		assert.equal(withTicket.ok, false, "refused while it has a ticket");
		assert.match(withTicket.error ?? "", /ticket/i);
		assert.ok(
			(await agentRecords(stateDir))?.some((a) => a.id === c),
			"c still listed",
		);

		// Neither: deleted.
		const e = await agentAdd(d, "nova");
		await agentWriteLogin(agentClaudeDir(stateDir, e), {
			account: "00000000-0000-4000-8000-0000000000e1",
		});
		const ok = await agentDelete(d, "nova", e);
		assert.equal(ok.ok, true, `delete e: ${ok.error}`);
		assert.ok(
			!(await agentRecords(stateDir))?.some((a) => a.id === e),
			"e gone from agents.json",
		);
		await assert.rejects(stat(join(stateDir, "agents", e)), "e's dir gone");
		await waitFor(
			() => agentViews(d, "nova")?.every((a) => a.id !== e),
			"the runner frame drops e",
		);
		assert.ok(
			!(await agentsListed(w.http))?.nova?.some((a) => a.id === e),
			"the API drops e",
		);
	});
});
