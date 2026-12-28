/**
 * FOX-114 end to end, the protocol half: a session's turns (distinct main
 * line assistant responses with a usage) and peak context (the largest
 * input + cache write + cache read of one of them), counted by the runner
 * from out.jsonl and reported with its usage (ticket op `cost`, planner op
 * `planner.usage`); an old runner's report without them is kept as before.
 * Each test its own hub with a NOVA and a Rho runner on the fake claude
 * (`fixtures/finish-world.ts`); the assistant lines are written by the
 * fake claude's `EMIT` lines (`fixtures/turns.ts`), whose own echo carries
 * no usage. The page's parts are in e2e-usage-turns-ui.test.ts.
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
import { eventually, nearUsd, plannerUsageOf, tk } from "./fixtures/usage.ts";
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

	test("an old runner's report without turns and peakContext next to a new one's: the hub keeps its tokens and USD as before, with no turns / peakContext keys, and the new runner's numbers [FOX-114 AC3]", async () => {
		const w = await freshWorld();
		const id = w.tickets.create(
			{
				title: "舊格式用量",
				repo: "fox",
				story: "身為擁有者，我想要舊格式用量。",
				acceptance: ["照做"],
			},
			"user",
		).id;
		const onTicket = w.relay.onTicket;
		assert.ok(onTicket, "tickets enabled");
		const newer = tk(10, 200, 3000, 40);
		await onTicket(
			{
				t: "ticket",
				rid: "new",
				ticket: id,
				session: "sess-new",
				op: "cost",
				args: {
					usd: 0.5,
					tokens: newer,
					sessions: [
						{
							session: "sess-new",
							role: "ticket",
							usd: 0.5,
							tokens: newer,
							turns: 12,
							peakContext: 345_678,
						},
					],
				},
			},
			"nova",
		);
		const older = tk(7, 70, 700, 7);
		await onTicket(
			{
				t: "ticket",
				rid: "old",
				ticket: id,
				session: "sess-old",
				op: "cost",
				args: {
					usd: 0.25,
					tokens: older,
					sessions: [
						{ session: "sess-old", role: "worker", usd: 0.25, tokens: older },
					],
				},
			},
			"rho",
		);
		const t = must(w, id);
		assert.ok(nearUsd(t.costs?.rho, 0.25), `rho cost ${t.costs?.rho}`);
		assert.ok(nearUsd(t.costUsd, 0.75), `cost ${t.costUsd}`);
		assert.deepEqual(t.usage?.rho?.tokens, older);
		const old = t.usage?.rho?.sessions[0];
		assert.deepEqual(old, {
			session: "sess-old",
			role: "worker",
			usd: 0.25,
			tokens: older,
		});
		const fresh = t.usage?.nova?.sessions[0];
		assert.equal(fresh?.turns, 12, JSON.stringify(fresh));
		assert.equal(fresh?.peakContext, 345_678, JSON.stringify(fresh));

		// Planners likewise: an old report is kept without the two keys.
		const at = new Date().toISOString();
		await onTicket(
			{
				t: "ticket",
				rid: "p-old",
				session: "plan-old",
				op: "planner.usage",
				args: { usd: 0.05, tokens: tk(1, 2, 3, 4), at },
			},
			"rho",
		);
		await onTicket(
			{
				t: "ticket",
				rid: "p-new",
				session: "plan-new",
				op: "planner.usage",
				args: {
					usd: 0.1,
					tokens: tk(5, 6, 7, 8),
					at,
					turns: 3,
					peakContext: 18,
				},
			},
			"nova",
		);
		const rows = await plannerUsageOf(w.http);
		const po = rows.find((r) => r.session === "plan-old");
		assert.deepEqual(po?.tokens, tk(1, 2, 3, 4));
		assert.ok(nearUsd(po?.usd, 0.05));
		assert.ok(po && !("turns" in po) && !("peakContext" in po), `${po}`);
		const pn = rows.find((r) => r.session === "plan-new");
		assert.equal(pn?.turns, 3, JSON.stringify(pn));
		assert.equal(pn?.peakContext, 18, JSON.stringify(pn));
	});
});
