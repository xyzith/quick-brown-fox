/**
 * FOX-198 end to end: `ticket draft create|update` tells a planner how big the
 * draft's booking is against one 5-hour total: the biggest among the accounts
 * that can take the repo. A real hub, real runners with fake claude, the real
 * CLI with the planner's env; no browser. What the prompts say about it:
 * e2e-main/ticket-size-prompts.ts.
 */

import assert from "node:assert/strict";
import { afterEach, before, describe, test } from "node:test";
import type { RunnerId } from "@fox/shared";
import type { DeviceClient } from "../src/devtools/device.ts";
import { gateAccount, gateRunner } from "./fixtures/agent-gates.ts";
import { agentApi, agentPut } from "./fixtures/agents.ts";
import { bookingFlags, totalSet } from "./fixtures/booking.ts";
import {
	type FinishWorld,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { sessionInitLine } from "./fixtures/reassign.ts";
import { runnerCli } from "./fixtures/util.ts";

const [X, Y, Z] = ["1", "2", "3"].map(gateAccount);
const WHY = "Clearly not like the others";

/** The assumed `bookingSize` of a draft command's output. */
interface BookingSize {
	usd?: number;
	totalUsd?: number;
	percent?: number;
	tooBig?: boolean;
	unknown?: string;
}
type Env = Record<string, string>;

/** A planner on NOVA: the env its CLI calls run with. */
async function plannerEnv(w: FinishWorld, d: DeviceClient): Promise<Env> {
	const a = await d.command(
		"session.create",
		{ cwd: w.clones.nova, prompt: "Plan it", planner: true },
		undefined,
		"nova",
	);
	assert.equal(a.ok, true, a.error ?? "");
	const { sessionId } = a.result as { sessionId: string };
	return (await sessionInitLine(w, "nova", sessionId)).foxEnv;
}

/** Runs `ticket draft …`; the draft's id and the size its output gives. */
async function draft(env: Env, ...args: string[]) {
	const r = await runnerCli(env, ["ticket", "draft", ...args]);
	assert.equal(r.code, 0, r.stderr);
	const out = JSON.parse(r.stdout) as { id: number; bookingSize?: BookingSize };
	assert.ok(out.bookingSize, "the output has bookingSize");
	return { id: String(out.id), size: out.bookingSize };
}
const create = (env: Env, usd: number) =>
	draft(
		env,
		"create",
		"--title",
		"Planned",
		"--story",
		"Planned.",
		"--criterion",
		"Do it",
		...bookingFlags(usd, WHY),
	);

/** The owner turns the repo off on a runner's card. */
async function repoOff(w: FinishWorld, runner: RunnerId) {
	const r = await agentApi(w.http, "PUT", `/runners/${runner}/settings`, {
		repos: { fox: false },
	});
	assert.equal(r.status, 200, r.json.error ?? "");
}

function assertUnknown(size: BookingSize) {
	assert.match(size.unknown ?? "", /size/i, "says what cannot be judged");
	assert.match(size.unknown ?? "", /cannot|can't|unknown|not known/i);
	assert.ok(!("tooBig" in size), "no tooBig");
	assert.ok(!("percent" in size), "no percent");
}

before(() => finishSetup("fox-e2e-ticket-size-"));
afterEach(finishTeardown);

describe("a draft's booking against a 5-hour total (FOX-198)", () => {
	test("the biggest total that can take the repo is $100 (bigger ones: a runner with the repo off, an agent with Tickets off): a $40 draft is 40% and not too big, updated to $120 it is 120% and too big [FOX-198 AC1]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d, agents } = await gateRunner(w, "nova", [X, Y]);
		const { agents: rho } = await gateRunner(w, "rho", [Z]);
		await totalSet(w, "nova", agents[0].id, 100);
		await totalSet(w, "nova", agents[1].id, 400);
		await agentPut(w.http, "nova", agents[1].id, { tickets: false });
		await totalSet(w, "rho", rho[0].id, 1000);
		await repoOff(w, "rho");
		const env = await plannerEnv(w, d);
		const made = await create(env, 40);
		assert.deepEqual(made.size, {
			usd: 40,
			totalUsd: 100,
			percent: 40,
			tooBig: false,
		});
		const { size } = await draft(
			env,
			"update",
			made.id,
			...bookingFlags(120, WHY),
		);
		assert.deepEqual(size, {
			usd: 120,
			totalUsd: 100,
			percent: 120,
			tooBig: true,
		});
	});

	test("two accounts that can take the repo, $50 and $200: an $80 draft is measured against $200, 40% and not too big [FOX-198 AC2]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d, agents } = await gateRunner(w, "nova", [X]);
		const { agents: rho } = await gateRunner(w, "rho", [Y]);
		await totalSet(w, "nova", agents[0].id, 50);
		await totalSet(w, "rho", rho[0].id, 200);
		const { size } = await create(await plannerEnv(w, d), 80);
		assert.deepEqual(size, {
			usd: 80,
			totalUsd: 200,
			percent: 40,
			tooBig: false,
		});
	});

	test("no account has a total: the output says the size cannot be judged, with no percent and no too big, however dear the draft; a total only on an account that cannot take the repo changes nothing [FOX-198 AC3]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d } = await gateRunner(w, "nova", [X]);
		const { agents: rho } = await gateRunner(w, "rho", [Y]);
		const env = await plannerEnv(w, d);
		const made = await create(env, 5000);
		assertUnknown(made.size);
		await repoOff(w, "rho");
		await totalSet(w, "rho", rho[0].id, 100);
		const again = await draft(env, "update", made.id, "--title", "Renamed");
		assertUnknown(again.size);
	});
});
