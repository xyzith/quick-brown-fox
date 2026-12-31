/**
 * FOX-356: the model and effort the runner names for each session, by what
 * the session is for, in the argv of the fake CLIs (new and resumed).
 * Grok gets none of it, nor a Claude model's name in its prompt. The models a
 * ticket's prompt names for its subagents: models.test.ts.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import type { DeviceClient } from "../src/devtools/device.ts";
import { gateAccount, gateRunner } from "./fixtures/agent-gates.ts";
import { agentPut } from "./fixtures/agents.ts";
import { artReady, artWorld } from "./fixtures/art.ts";
import { sayTo } from "./fixtures/edit-ask.ts";
import {
	type FinishWorld,
	finishReady,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import {
	grokAgent,
	grokHome,
	grokIdle,
	grokRunner,
	grokRuns,
} from "./fixtures/grok.ts";
import { phaseDocsOf } from "./fixtures/phase-docs.ts";
import {
	runningOn,
	sessionIdle,
	sessionInitLine,
	sessionOut,
	worktreeOf,
} from "./fixtures/reassign.ts";
import { jsonLines } from "./fixtures/turns.ts";
import { waitFor } from "./fixtures/util.ts";

before(() => finishSetup("fox-e2e-models-"));
afterEach(() => finishTeardown());

/** NOVA with one claude agent that takes tickets and chats. */
async function claudeWorld() {
	const w = await finishWorld({ order: ["nova", "rho"] });
	const { d } = await gateRunner(w, "nova", [gateAccount("1")]);
	return { w, d };
}

/** A session the owner opens on NOVA; its id. */
async function open(w: FinishWorld, d: DeviceClient, body: object) {
	const { sessionId } = (await d.request(
		"session.create",
		{ cwd: w.clones.nova, prompt: "hello", ...body } as never,
		"nova",
	)) as { sessionId: string };
	return sessionId;
}

/** Closes session `sid` after its turn and resumes it; the resumed claude's argv. */
async function resumed(w: FinishWorld, d: DeviceClient, sid: string) {
	await sessionIdle(w, "nova", sid);
	await waitFor(
		async () => (await d.command("session.close", { sessionId: sid })).ok,
		`${sid} closed`,
	);
	await sayTo(d, sid, "go on");
	return waitFor(
		async () =>
			(
				jsonLines(await sessionOut(w, "nova", sid)) as { argv?: string[] }[]
			).findLast((l) => l.argv?.includes("--resume"))?.argv,
		`the resumed init of ${sid}`,
	) as Promise<string[]>;
}

/** `argv` names this model and effort, each once. */
function runsWith(argv: string[], model: string, effort: string, when: string) {
	const values = (flag: string) =>
		argv.flatMap((a, i) => (a === flag ? [argv[i + 1]] : []));
	assert.deepEqual(
		{ model: values("--model"), effort: values("--effort") },
		{ model: [model], effort: [effort] },
		when,
	);
}

/** The session's claude has this model and effort, new and resumed. */
async function bothRunWith(
	w: FinishWorld,
	d: DeviceClient,
	sid: string,
	model: string,
	effort: string,
) {
	const { argv } = await sessionInitLine(w, "nova", sid);
	runsWith(argv, model, effort, "at start");
	runsWith(await resumed(w, d, sid), model, effort, "on resume");
}

/** Ticket `id`'s session on NOVA, its worktree kept when it is closed. */
async function ticketSession(w: FinishWorld, id: number) {
	const sid = await runningOn(w, id, "nova");
	await sessionInitLine(w, "nova", sid);
	await writeFile(join(worktreeOf(w, "nova", sid), "wip.txt"), "wip\n");
	return sid;
}

describe("model and effort of a claude agent's sessions (FOX-356)", () => {
	for (const [kind, body] of [
		["planner", { planner: true }],
		["concept", { concept: {} }],
		["manager", { manager: true }],
	] as const)
		test(`a ${kind} session runs with --model opus --effort high, new and resumed [FOX-356 AC1]`, async () => {
			const { w, d } = await claudeWorld();
			await bothRunWith(w, d, await open(w, d, body), "opus", "high");
		});

	test("a feature ticket's session runs with --model opus --effort medium, new and resumed [FOX-356 AC2]", async () => {
		const { w, d } = await claudeWorld();
		const sid = await ticketSession(w, await finishReady(w, "a lamp switch"));
		await bothRunWith(w, d, sid, "opus", "medium");
	});

	test("an art ticket's session runs with --model opus --effort high, new and resumed [FOX-356 AC3]", async () => {
		const { w, d } = await artWorld();
		const sid = await ticketSession(
			w,
			await artReady({ w, d }, "a lamp picture"),
		);
		await bothRunWith(w, d, sid, "opus", "high");
	});
});

describe("a Grok agent's sessions (FOX-356)", () => {
	test(`a ticket session gives Grok no model and no effort, new and resumed, and its prompt names neither opus nor sonnet [FOX-356 AC5]`, async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d } = await grokRunner(w, "nova");
		await agentPut(w.http, "nova", "claude", { tickets: false });
		const agent = await grokAgent(w, d, "nova");
		const sid = await runningOn(
			w,
			await finishReady(w, "a lamp switch"),
			"nova",
		);
		await grokIdle(d, "nova", sid);
		await sayTo(d, sid, "go on");
		const runs = await waitFor(async () => {
			const all = await grokRuns(grokHome(w, "nova", agent));
			return all.length >= 2 && all;
		}, "Grok ran for both messages");
		for (const { argv, prompt } of runs) {
			for (const a of argv)
				assert.doesNotMatch(a, /^(-m|--model|--(reasoning-)?effort)(=|$)/);
			const rules = argv[argv.indexOf("--rules") + 1];
			const docs = phaseDocsOf(argv, rules).mdFiles;
			for (const phase of ["build", "review"])
				assert.ok(
					docs.some((f) => f.path.includes(`/${phase}/`) && f.text),
					`the ${phase} document is there to read`,
				);
			for (const text of [...argv, prompt, ...docs.map((f) => f.text ?? "")])
				assert.doesNotMatch(text, /opus|sonnet/i);
		}
	});
});
