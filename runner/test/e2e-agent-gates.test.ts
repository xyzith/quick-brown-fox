/**
 * FOX-178 end to end, the protocol half: which agent gets a ticket. A full
 * runner, a shut account and a paused agent or runner are passed over; an
 * interrupted ticket goes on with its own agent; test jobs look only at the
 * runner's switches. World and helpers: fixtures/agent-gates.ts. The page's
 * half is runner/test/e2e-agent-gates-ui.test.ts.
 */

import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import type { RunnerId } from "@fox/shared";
import { RESUME_TEXT } from "../src/quota.ts";
import {
	gateAccount,
	gateChat,
	gateDirs,
	gateRunner,
	gateRunsOn,
	gateShut,
} from "./fixtures/agent-gates.ts";
import { agentApi, agentPut, agentViews } from "./fixtures/agents.ts";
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
	autoStart,
	ranOnReady,
	sessionIdle,
	sessionInitLine,
	sessionOut,
} from "./fixtures/reassign.ts";
import { runnerCli, tamperTicket, waitFor } from "./fixtures/util.ts";

const X = gateAccount("1");
const Y = gateAccount("2");
const Z = gateAccount("3");

/** A ready ticket that ran on `role` with `agent` before. */
const ranWith = async (
	w: FinishWorld,
	key: Parameters<typeof ranOnReady>[1],
	role: RunnerId,
	agent: string,
	title: string,
) =>
	(
		await ranOnReady(w, key, role, title, {
			before: (id) =>
				tamperTicket(join(w.dir, "hub.db"), id, (x) => {
					x.agent = agent;
				}),
		})
	).id;

const stillReady = (w: FinishWorld, id: number) => () =>
	finishTicket(w, id).status === "ready";

before(() => finishSetup("fox-e2e-agent-gates-"));
afterEach(() => finishTeardown());

describe("which agent gets a ticket (FOX-178)", () => {
	test("a full machine passes both its agents over: one ticket on each of NOVA's two agents is its limit of 2, the third goes to Rho [FOX-178 AC1]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		w.relay.setLimits({ nova: 2, rho: 1 });
		const { agents: n } = await gateRunner(w, "nova", [X, Y]);
		const { agents: p } = await gateRunner(w, "rho", [Z]);
		await gateRunsOn(w, await finishReady(w, "一"), "nova", n[0]);
		await agentPut(w.http, "nova", n[0].id, { tickets: false });
		await gateRunsOn(w, await finishReady(w, "二"), "nova", n[1]);
		await agentPut(w.http, "nova", n[0].id, { tickets: true });
		await gateRunsOn(w, await finishReady(w, "三"), "rho", p[0]);
	});

	test("an open chat takes no place: with a chat open and one ticket running NOVA (limit 2) still gets the second, the third goes to Rho [FOX-178 AC1]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		w.relay.setLimits({ nova: 2, rho: 1 });
		const { d, agents: n } = await gateRunner(w, "nova", [X, Y]);
		const { agents: p } = await gateRunner(w, "rho", [Z]);
		const chat = await gateChat(d, "nova", n[1].id, "hello");
		await sessionInitLine(w, "nova", chat);
		await gateRunsOn(w, await finishReady(w, "一"), "nova", n[0]);
		await gateRunsOn(w, await finishReady(w, "二"), "nova", n[0]);
		await gateRunsOn(w, await finishReady(w, "三"), "rho", p[0]);
	});

	test("a shut account is passed over on every runner: NOVA's agent is rejected, Rho's first agent has the same account, the ticket goes to Rho's second [FOX-178 AC3]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d, agents: n } = await gateRunner(w, "nova", [X]);
		const { agents: p } = await gateRunner(w, "rho", [X, Y]);
		await gateChat(d, "nova", n[0].id, "REJECT 3600");
		await gateShut(d, "nova", n[0].id);
		await gateRunsOn(w, await finishReady(w, "一"), "rho", p[1]);
	});

	test("a shut account is passed over on one runner: NOVA's two agents share it, the second is rejected, the ticket goes to NOVA's third [FOX-178 AC3]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d, agents: n } = await gateRunner(w, "nova", [X, X, Y]);
		await gateChat(d, "nova", n[1].id, "REJECT 3600");
		await gateShut(d, "nova", n[1].id);
		await gateRunsOn(w, await finishReady(w, "一"), "nova", n[2]);
	});

	test("agents of one account share the 5h estimate: at 45% with one ticket running on NOVA's agent, Rho's agent of the same account gets none, its other one does [FOX-178 AC3]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		w.relay.setLimits({ nova: 1, rho: 2 });
		const { d, agents: n } = await gateRunner(w, "nova", [X]);
		const { agents: p } = await gateRunner(w, "rho", [X, Y]);
		await gateChat(d, "nova", n[0].id, "RATE 0.45 0.1");
		await waitFor(
			() =>
				JSON.stringify(agentViews(d, "nova")?.[0] ?? {}).includes(
					'"utilization":0.45',
				),
			"the hub has the 45%",
		);
		await gateRunsOn(w, await finishReady(w, "一"), "nova", n[0]);
		await gateRunsOn(w, await finishReady(w, "二"), "rho", p[1]);
	});

	test("an agent with Tickets off is passed over; a ticket that ran with it still goes back to it [FOX-178 AC4]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		w.relay.setLimits({ nova: 3 });
		const { d, agents: n } = await gateRunner(w, "nova", [X, Y]);
		await agentPut(w.http, "nova", n[0].id, { tickets: false });
		const old = await ranWith(w, d.key, "nova", n[0].id, "跑過的");
		await gateRunsOn(w, old, "nova", n[0]);
		await gateRunsOn(w, await finishReady(w, "新的"), "nova", n[1]);
	});

	test("a runner with auto-start off is passed over with all its agents; a ticket that ran there waits and starts there once it is on again [FOX-178 AC4]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		w.relay.setLimits({ nova: 3 });
		const { d, agents: n } = await gateRunner(w, "nova", [X, Y]);
		const { agents: p } = await gateRunner(w, "rho", [Z]);
		await autoStart(w, d, "nova", false);
		const old = await ranWith(w, d.key, "nova", n[1].id, "跑過的");
		await gateRunsOn(w, await finishReady(w, "新的"), "rho", p[0]);
		await finishHolds(stillReady(w, old), "the ticket waits for its runner");
		await autoStart(w, d, "nova", true);
		await gateRunsOn(w, old, "nova", n[1]);
	});

	for (const other of ["open", "shut for an hour"])
		test(`a ticket cut off by its quota goes on by itself once its account's gate reopens: same session, same agent, NOVA's other account ${other} [FOX-178 AC6]`, async () => {
			const w = await finishWorld({ order: ["nova", "rho"] });
			const { d, agents: n } = await gateRunner(w, "nova", [X, Y], {
				quotaRerunMs: 200,
			});
			await agentPut(w.http, "nova", n[0].id, { tickets: false });
			const id = await finishReady(w, "一");
			const sid = await gateRunsOn(w, id, "nova", n[1]);
			await agentPut(w.http, "nova", n[0].id, { tickets: true });
			await sessionIdle(w, "nova", sid);
			if (other !== "open") {
				await gateChat(d, "nova", n[0].id, "REJECT 3600");
				await gateShut(d, "nova", n[0].id);
			}
			const ack = await d.command(
				"session.send",
				{ sessionId: sid, text: "REJECT 4" },
				undefined,
				"nova",
			);
			assert.ok(ack.ok, JSON.stringify(ack));
			await gateShut(d, "nova", n[1].id);
			await waitFor(
				async () => (await sessionOut(w, "nova", sid)).includes(RESUME_TEXT),
				"the runner sent the continue message",
			);
			const t = finishTicket(w, id);
			assert.equal(t.status, "running");
			assert.deepEqual(t.sessions, [sid], "the same session");
			assert.deepEqual(
				[...new Set(await gateDirs(w, "nova", sid))],
				[n[1].dir],
				"every claude of the session ran with its agent's login",
			);
		});
});

describe("test jobs look only at the runner's switches (FOX-178)", () => {
	/** NOVA with two agents and e2e off, a ticket session on it, the suite's marker. */
	async function sessionOnNova(testWaitMs: number) {
		let marker = "";
		const w = await finishWorld({
			order: ["nova", "rho"],
			seed: async (work) => {
				marker = join(work, "..", "ran.txt");
				await mkdir(join(work, ".fox"), { recursive: true });
				await writeFile(
					join(work, ".fox/test-e2e"),
					`#!/usr/bin/env bash
if [[ \${1:-} == --list ]]; then echo fake.e2e.ts; exit 0; fi
git rev-parse --path-format=absolute --git-common-dir >> ${JSON.stringify(marker)}
printf 'TAP version 13\\nok 1 - fake\\n1..1\\n# pass 1\\n# fail 0\\n'
`,
					{ mode: 0o755 },
				);
				await writeFile(join(work, "fake.e2e.ts"), "\n");
			},
		});
		const { agents: n } = await gateRunner(w, "nova", [X, Y], {
			testWaitMs,
		});
		const r = await agentApi(w.http, "PUT", "/runners/nova/caps", {
			caps: { "test-e2e": false },
		});
		assert.equal(r.status, 200, JSON.stringify(r.json));
		const sid = await gateRunsOn(w, await finishReady(w, "一"), "nova", n[0]);
		const env = (await sessionInitLine(w, "nova", sid)).foxEnv;
		const ran = async () =>
			(await readFile(marker, "utf8").catch(() => ""))
				.split("\n")
				.filter(Boolean);
		const testE2e = async () => {
			const o = await runnerCli(env, [
				"ticket",
				"test",
				"e2e",
				"--file",
				"fake.e2e.ts",
			]);
			assert.ok(o.stdout.startsWith("{"), `${o.stdout}\n${o.stderr}`);
			return JSON.parse(o.stdout) as Record<string, unknown>;
		};
		return { w, ran, testE2e };
	}

	test("a runner with e2e tests off gets no such job whatever its agents: it runs on Rho [FOX-178 AC7]", async () => {
		const { w, ran, testE2e } = await sessionOnNova(60_000);
		await gateRunner(w, "rho", [Z]);
		const o = await testE2e();
		assert.equal(o.ranOn, "Rho", JSON.stringify(o));
		assert.deepEqual(await ran(), [join(w.clones.rho, ".git")]);
	});

	test("with no other runner up the job waits, and runs on Rho once it is there [FOX-178 AC7]", async () => {
		const { w, ran, testE2e } = await sessionOnNova(1500);
		const o = await testE2e();
		assert.ok(o.waiting, `waiting: ${JSON.stringify(o)}`);
		assert.deepEqual(await ran(), [], "ran nowhere");
		await gateRunner(w, "rho", [Z]);
		await waitFor(async () => (await ran()).length > 0, "the suite ran");
		assert.deepEqual(await ran(), [join(w.clones.rho, ".git")]);
	});
});
