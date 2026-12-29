/**
 * FOX-114 end to end, the protocol half: a session's turns (distinct main
 * line assistant responses with a usage) and peak context (the largest
 * input + cache write + cache read of one of them), counted by the runner
 * from out.jsonl and reported with its usage (ticket op `cost`, planner op
 * `planner.usage`).
 * Each test its own hub with a NOVA and a Rho runner on the fake claude
 * (`fixtures/finish-world.ts`); the assistant lines are written by the
 * fake claude's `EMIT` lines (`fixtures/turns.ts`), whose own echo carries
 * no usage.
 */

import assert from "node:assert/strict";
import { afterEach, before, describe, test } from "node:test";
import type { RunnerId, SessionUsage } from "@fox/shared";
import {
	finishDevice as deviceOf,
	finishSetup,
	finishTeardown,
	finishWorld as freshWorld,
	finishTicket as must,
	finishReady as readyTicket,
	finishRunner as upRunner,
	type FinishWorld as World,
} from "./fixtures/finish-world.ts";
import { runningOn, sessionIdle, sessionOut } from "./fixtures/reassign.ts";
import {
	apiUsage,
	assistantLine,
	emitText,
	jsonLines,
	turnsOf,
} from "./fixtures/turns.ts";
import { eventually, plannerUsageOf } from "./fixtures/usage.ts";
import { waitFor } from "./fixtures/util.ts";

/** The first turn's lines: one response in two content events, another, a subagent's, one without usage. */
const TURN_A = [
	assistantLine("msg_a1", apiUsage(3, 1200, 40_000, 50), {
		content: [{ type: "thinking", thinking: "hm", signature: "x" }],
	}),
	assistantLine("msg_a1", apiUsage(3, 1200, 40_000, 50)),
	assistantLine("msg_a2", apiUsage(5, 800, 61_000, 70)),
	// A subagent's response: its own context, bigger than any main one.
	assistantLine("msg_sub", apiUsage(1, 500_000, 400_000, 9), {
		parent: "toolu_sub1",
	}),
	assistantLine("msg_nousage", undefined),
];
/** The second turn's: a new peak, and one smaller response. */
const TURN_B = [
	assistantLine("msg_b1", apiUsage(7, 2500, 90_000, 30)),
	assistantLine("msg_b2", apiUsage(2, 100, 20_000, 10)),
];

/** The session's share of ticket `id` on `role`. */
const sessionOf = (w: World, id: number, role: RunnerId, sid: string) =>
	must(w, id).usage?.[role]?.sessions.find((s) => s.session === sid);

/** A planner on `role` whose first message is `text`; its session id. */
async function startPlanner(
	w: World,
	d: Awaited<ReturnType<typeof deviceOf>>,
	role: RunnerId,
	text: string,
) {
	await waitFor(
		() => (role === "rho" ? d.runner("rho")?.online : d.isOnline("nova")),
		`device sees ${role}`,
	);
	const ack = await d.command(
		"session.create",
		{ cwd: w.clones[role], prompt: text, planner: true },
		undefined,
		role,
	);
	assert.equal(ack.ok, true, ack.error ?? "");
	return (ack.result as { sessionId: string }).sessionId;
}

before(() => finishSetup("fox-e2e-usage-turns-"));
afterEach(finishTeardown);

describe("turns and peak context of sessions (FOX-114)", () => {
	test("a ticket session over several turns with different usage: the hub keeps its turns and peakContext, the same numbers the transcript gives (one response split over two lines counts once; a subagent's response and a line without usage do not count) [FOX-114 AC1]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const id = await readyTicket(w, "輪數回報");
		const sid = await runningOn(w, id, "nova");
		await sessionIdle(w, "nova", sid);

		const a = await d.command(
			"session.send",
			{ sessionId: sid, text: `${emitText(TURN_A)}\nCOST 0.1` },
			undefined,
			"nova",
		);
		assert.equal(a.ok, true, a.error ?? "");
		const first = turnsOf(TURN_A);
		assert.deepEqual(first, { turns: 2, peakContext: 61_805 });
		await eventually(() => {
			const s = sessionOf(w, id, "nova", sid);
			assert.ok(s, "the session's share");
			assert.equal(s.turns, first.turns, JSON.stringify(s));
			assert.equal(s.peakContext, first.peakContext, JSON.stringify(s));
		});

		await sessionIdle(w, "nova", sid);
		const b = await d.command(
			"session.send",
			{ sessionId: sid, text: `${emitText(TURN_B)}\nCOST 0.1` },
			undefined,
			"nova",
		);
		assert.equal(b.ok, true, b.error ?? "");
		const both = turnsOf([...TURN_A, ...TURN_B]);
		assert.deepEqual(both, { turns: 4, peakContext: 92_507 });
		await eventually(() => {
			const s = sessionOf(w, id, "nova", sid);
			assert.equal(s?.turns, both.turns, JSON.stringify(s));
			assert.equal(s?.peakContext, both.peakContext, JSON.stringify(s));
		});
		await sessionIdle(w, "nova", sid);
		// Counted from the session's own out.jsonl: the same.
		assert.deepEqual(
			turnsOf(jsonLines(await sessionOut(w, "nova", sid))),
			both,
		);
		const s = sessionOf(w, id, "nova", sid) as SessionUsage;
		assert.equal(s.role, "ticket");
	});

	test("a planner's turns and peakContext: its usage row at /admin/api/usage carries them, counted like a ticket session's [FOX-114 AC1]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const p = await startPlanner(
			w,
			d,
			"nova",
			`plan C\n${emitText(TURN_A)}\nCOST 0.2`,
		);
		const want = turnsOf(TURN_A);
		await eventually(async () => {
			const row = (await plannerUsageOf(w.http)).find((x) => x.session === p);
			assert.ok(row, "the planner's row");
			assert.equal(row.turns, want.turns, JSON.stringify(row));
			assert.equal(row.peakContext, want.peakContext, JSON.stringify(row));
		});
		await sessionIdle(w, "nova", p);
		const s = await d.command(
			"session.send",
			{ sessionId: p, text: `${emitText(TURN_B)}\nCOST 0.1` },
			undefined,
			"nova",
		);
		assert.equal(s.ok, true, s.error ?? "");
		const both = turnsOf([...TURN_A, ...TURN_B]);
		await eventually(async () => {
			const row = (await plannerUsageOf(w.http)).find((x) => x.session === p);
			assert.equal(row?.turns, both.turns, JSON.stringify(row));
			assert.equal(row?.peakContext, both.peakContext, JSON.stringify(row));
		});
	});
});
