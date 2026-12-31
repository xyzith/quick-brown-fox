// FOX-350 end to end, on a $100 account ($1 is 1%) with a 90% threshold.
// Rho, the only e2e runner, never starts, so a test job really waits.

import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import type { DeviceClient } from "../src/devtools/device.ts";
import {
	type GateAgent,
	gateAccount,
	gateRunner,
	gateRunsOn,
} from "./fixtures/agent-gates.ts";
import { agentApi } from "./fixtures/agents.ts";
import { bookedReady, bookingSpend, bookingUse } from "./fixtures/booking.ts";
import {
	type FinishWorld,
	finishHolds,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { runningOn, sessionInitLine } from "./fixtures/reassign.ts";
import { YIELD_E2E, yieldCli } from "./fixtures/test-yield.ts";
import { putFile, waitFor } from "./fixtures/util.ts";

interface Scene {
	w: FinishWorld;
	d: DeviceClient;
	agent: GateAgent;
	id: number;
	sid: string;
}

async function seedSuite(work: string) {
	await putFile(join(work, "fake.e2e.ts"), "\n");
	await putFile(
		join(work, ".fox/test-e2e"),
		"#!/usr/bin/env bash\n[[ $1 == --list ]] && echo fake.e2e.ts\nexit 0\n",
		0o755,
	);
}

async function scene(
	limit: number,
	use: number,
	spent?: number,
): Promise<Scene> {
	const w = await finishWorld({
		order: ["nova", "rho"],
		seed: seedSuite,
		hub: { testYieldMs: 300 },
	});
	w.relay.setLimits({ nova: limit });
	w.relay.setCaps("nova", { "test-e2e": false });
	const { d, agents } = await gateRunner(w, "nova", [gateAccount("1")], {
		testWaitMs: 10_000,
	});
	const [agent] = agents;
	const r = await agentApi(w.http, "PUT", "/runners/nova/settings", {
		agents: {
			[agent.id]: {
				total: 100,
				thresholds: { five_hour: 90, seven_day: 90 },
			},
		},
	});
	assert.equal(r.status, 200, `settings: ${r.json.error}`);
	const id = await bookedReady(w, d, "Running", 20);
	const sid = await gateRunsOn(w, id, "nova", agent);
	if (spent !== undefined) await bookingSpend(w, d, id, sid, spent);
	await bookingUse(d, "nova", agent.id, use);
	const q = w.relay.schedulingState("nova", agent.id).quota;
	assert.equal(q?.thresholds?.five_hour, 0.9, "the threshold is 90%");
	assert.equal(q?.fiveHourTotal, 100, "the 5-hour total is $100");
	return { w, d, agent, id, sid };
}

function assertWaitsForTest({ w, id }: Scene) {
	const t = finishTicket(w, id);
	assert.equal(t.status, "running");
	assert.ok(t.waitingTest && !t.waitingTest.due, `ticket ${id} waits`);
}

async function startsWaiting(s: Scene) {
	const env = (await sessionInitLine(s.w, "nova", s.sid)).foxEnv;
	const o = await yieldCli(env, YIELD_E2E);
	assert.ok(o.res?.waitingTest, o.text);
	assertWaitsForTest(s);
}

// The $2 ticket approved second starts: proof the scheduler passed over the first.
async function passedOver({ w, d }: Scene) {
	const id = await bookedReady(w, d, "Next", 20);
	const small = await bookedReady(w, d, "Small", 2);
	const ready = () => finishTicket(w, id).status === "ready";
	await waitFor(
		() => !ready() || finishTicket(w, small).status === "running",
		"the scheduler decided on the two tickets",
	);
	await finishHolds(
		ready,
		`ticket ${id}, booked at 20%, must not start by itself`,
	);
}

before(() => finishSetup("fox-e2e-reserve-running-"));
afterEach(async () => {
	await finishTeardown();
});

describe("every running ticket reserves what it will still use (FOX-350)", () => {
	test("at 65%, a running ticket booked 20% that spent 30%: another booked 20% does not start by itself (65 + 10 + 20) [FOX-350 AC1]", async () => {
		await passedOver(await scene(3, 0.65, 30));
	});

	test("at 65%, a running ticket booked 20% that spent 2% waits for its test: another booked 20% does not start by itself (65 + 18 + 20) [FOX-350 AC2]", async () => {
		const s = await scene(3, 0.65, 2);
		await startsWaiting(s);
		await passedOver(s);
		assertWaitsForTest(s);
	});

	test("the waiting ticket that gave its place to another still reserves its 20%: at 40% a third booked 20% does not start by itself (40 + 20 + 20 + 20) [FOX-350 AC3]", async () => {
		const s = await scene(1, 0.1);
		await startsWaiting(s);
		const next = await bookedReady(s.w, s.d, "Second", 20);
		await runningOn(s.w, next, "nova");
		await bookingUse(s.d, "nova", s.agent.id, 0.4);
		s.w.relay.setLimits({ nova: 3 });
		await passedOver(s);
		assertWaitsForTest(s);
	});
});
