/**
 * FOX-177 end to end, the protocol half: a runner holds agents (one claude
 * login each); an agent with work cannot be deleted. Which agent gets a
 * ticket: e2e-agent-gates.test.ts. The NOVA and Rho world is fixtures/finish-world.ts (only NOVA
 * is started); agent helpers are fixtures/agents.ts. The page's half is
 * runner/test/e2e-agents-ui.test.ts.
 */

import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import type { Ticket } from "@fox/shared";
import {
	agentAdd,
	agentClaudeDir,
	agentDelete,
	agentRecords,
	agentSessionConfig,
	agentsListed,
	agentViews,
	agentWriteLogin,
} from "./fixtures/agents.ts";
import {
	type FinishWorld,
	finishDevice,
	finishReady,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { autoStart } from "./fixtures/reassign.ts";
import { tamperTicket, waitFor } from "./fixtures/util.ts";

const REL = "work/fox";
const ACCOUNT_A = "00000000-0000-4000-8000-0000000000a2";
const ACCOUNT_B = "00000000-0000-4000-8000-0000000000b2";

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
