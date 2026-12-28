/**
 * FOX-98 end to end, the protocol half: the runner reports a ticket's
 * tokens (input / cache write / cache read / output) and each session's
 * share with its cost (ticket op `cost`), absolute and per runner; and each
 * planner session's absolute total (op `planner.usage`), which the hub keeps
 * per runner + session and lists at /admin/api/usage. Each test its own hub
 * with a NOVA and a Rho runner on the fake claude (`fixtures/finish-world.ts`):
 * a turn without a USAGE line uses 10 100 900 20 tokens and costs 0.001.
 * The page's parts are in e2e-usage-ui.test.ts.
 */

import assert from "node:assert/strict";
import { afterEach, before, describe, test } from "node:test";
import {
	type RunnerId,
	type RunnerUsage,
	type Ticket,
	ticketTokens,
} from "@fox/shared";
import {
	finishDevice as deviceOf,
	finishSetup,
	finishTeardown,
	finishWorld as freshWorld,
	finishHolds as holds,
	finishTicket as must,
	finishReady as readyTicket,
	finishRunner as upRunner,
	type FinishWorld as World,
} from "./fixtures/finish-world.ts";
import {
	answerReady,
	blockOn,
	reassignTo,
	runningOn,
	sessionIdle,
	stopRunner,
} from "./fixtures/reassign.ts";
import { eventually, nearUsd, plannerUsageOf, tk } from "./fixtures/usage.ts";
import { waitFor } from "./fixtures/util.ts";

const usageOf = (w: World, id: number, role: RunnerId) =>
	must(w, id).usage?.[role];

/** What the hub keeps of a ticket's cost and usage. */
const kept = (t: Ticket) =>
	JSON.stringify({ costs: t.costs, costUsd: t.costUsd, usage: t.usage });

/** `role`'s share of ticket `id` is `tokens` and `usd`, one session `sid` with role ticket. */
function share(
	w: World,
	id: number,
	role: RunnerId,
	sid: string,
	tokens: ReturnType<typeof tk>,
	usd: number,
) {
	const t = must(w, id);
	const u = t.usage?.[role];
	assert.deepEqual(u?.tokens, tokens, `${role}'s tokens`);
	assert.ok(nearUsd(t.costs?.[role], usd), `${role}'s cost ${t.costs?.[role]}`);
	assert.equal(u?.sessions.length, 1, `${role}'s sessions`);
	const s = u?.sessions[0];
	assert.equal(s?.session, sid);
	assert.equal(s?.role, "ticket");
	assert.deepEqual(s?.tokens, tokens);
	assert.ok(nearUsd(s?.usd, usd), `the session's cost ${s?.usd}`);
}

/** A planner on `role` whose first turn says `text`; its session id. */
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

before(() => finishSetup("fox-e2e-usage-"));
afterEach(finishTeardown);

describe("token usage of tickets and planners (FOX-98)", () => {
	test("a ticket session's turns: the hub keeps the runner's input / cache write / cache read / output totals and cost, per session with its role; the same report again (and on reconnect) changes nothing [FOX-98 AC1]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const id = await readyTicket(w, "用量回報");
		const sid = await runningOn(w, id, "nova");
		await sessionIdle(w, "nova", sid);
		const a = await d.command(
			"session.send",
			{ sessionId: sid, text: "USAGE 1000 200 3000 40\nCOST 0.5" },
			undefined,
			"nova",
		);
		assert.equal(a.ok, true, a.error ?? "");
		// The brief's turn and this one.
		const want = tk(1010, 300, 3900, 60);
		await eventually(() => share(w, id, "nova", sid, want, 0.501));
		assert.deepEqual(ticketTokens(must(w, id)), want);
		assert.ok(nearUsd(must(w, id).costUsd, 0.501));

		// The same absolute report again, as a frame from NOVA's slot.
		const t0 = must(w, id);
		const u = t0.usage?.nova as RunnerUsage;
		const before = JSON.stringify(t0);
		await w.relay.onTicket?.(
			{
				t: "ticket",
				rid: "again",
				ticket: id,
				session: sid,
				op: "cost",
				args: { usd: t0.costs?.nova, tokens: u.tokens, sessions: u.sessions },
			},
			"nova",
		);
		assert.equal(JSON.stringify(must(w, id)), before, "nothing changed");

		// A reconnecting runner reports again: still the same totals.
		const k = kept(must(w, id));
		await stopRunner(w, "nova");
		await upRunner(w, "nova");
		await holds(
			() => kept(must(w, id)) === k,
			"the totals stay after a reconnect",
			1500,
		);
	});

	test("a ticket ran on NOVA and then on the Rho: its tokens are the sum of both runners' shares, and one runner reporting again never overwrites the other's [FOX-98 AC2]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const id = await readyTicket(w, "兩邊的用量");
		const sidN = await runningOn(w, id, "nova");
		await sessionIdle(w, "nova", sidN);
		const a = await d.command(
			"session.send",
			{ sessionId: sidN, text: "USAGE 100 20 300 4\nCOST 0.5" },
			undefined,
			"nova",
		);
		assert.equal(a.ok, true, a.error ?? "");
		const nova = tk(110, 120, 1200, 24);
		await eventually(() => share(w, id, "nova", sidN, nova, 0.501));

		blockOn(w, id, sidN);
		await stopRunner(w, "nova");
		await answerReady(w, d.key, id);
		await upRunner(w, "rho");
		const r = await reassignTo(w, d.key, id, "rho");
		assert.equal(r.status, 200, r.error ?? "");
		const sidP = await runningOn(w, id, "rho");
		await sessionIdle(w, "rho", sidP);
		await waitFor(() => d.runner("rho")?.online, "device sees the Rho");
		const b = await d.command(
			"session.send",
			{ sessionId: sidP, text: "USAGE 7 0 70 3\nCOST 0.25" },
			undefined,
			"rho",
		);
		assert.equal(b.ok, true, b.error ?? "");
		const rho = tk(17, 100, 970, 23);
		await eventually(() => share(w, id, "rho", sidP, rho, 0.251));
		share(w, id, "nova", sidN, nova, 0.501);
		assert.deepEqual(ticketTokens(must(w, id)), tk(127, 220, 2170, 47));
		assert.ok(nearUsd(must(w, id).costUsd, 0.752));

		// The Rho reports again after another turn: NOVA's share stays.
		await sessionIdle(w, "rho", sidP);
		const c = await d.command(
			"session.send",
			{ sessionId: sidP, text: "USAGE 1 1 1 1\nCOST 0.1" },
			undefined,
			"rho",
		);
		assert.equal(c.ok, true, c.error ?? "");
		const rho2 = tk(18, 101, 971, 24);
		await eventually(() => share(w, id, "rho", sidP, rho2, 0.351));
		share(w, id, "nova", sidN, nova, 0.501);
		assert.deepEqual(ticketTokens(must(w, id)), tk(128, 221, 2171, 48));

		// NOVA back online reports its own share again: the Rho's stays.
		await upRunner(w, "nova");
		await holds(
			() =>
				JSON.stringify(usageOf(w, id, "rho")?.tokens) ===
					JSON.stringify(rho2) &&
				JSON.stringify(usageOf(w, id, "nova")?.tokens) === JSON.stringify(nova),
			"both shares stay",
			1500,
		);
	});

	test("planner sessions on NOVA and on the Rho: the hub lists each one's absolute cost, tokens and last activity per runner + session; another turn replaces its row, a repeat adds nothing [FOX-98 AC9]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		const t0 = Date.now();
		const pN = await startPlanner(
			w,
			d,
			"nova",
			"plan A\nUSAGE 100 50 850 10\nCOST 0.2",
		);
		const pP = await startPlanner(
			w,
			d,
			"rho",
			"plan B\nUSAGE 10 0 90 5\nCOST 0.05",
		);
		const rowOf = async (session: string) =>
			(await plannerUsageOf(w.http)).find((p) => p.session === session);
		await eventually(async () => {
			const list = await plannerUsageOf(w.http);
			assert.equal(list.length, 2, JSON.stringify(list));
			const n = list.find((p) => p.session === pN);
			const p = list.find((p) => p.session === pP);
			assert.equal(n?.runner, "nova");
			assert.deepEqual(n?.tokens, tk(100, 50, 850, 10));
			assert.ok(nearUsd(n?.usd, 0.2), `NOVA planner usd ${n?.usd}`);
			assert.equal(p?.runner, "rho");
			assert.deepEqual(p?.tokens, tk(10, 0, 90, 5));
			assert.ok(nearUsd(p?.usd, 0.05), `Rho planner usd ${p?.usd}`);
			for (const x of [n, p]) {
				const at = Date.parse(x?.at ?? "");
				assert.ok(at >= t0 - 1000 && at <= Date.now() + 1000, x?.at);
			}
		});

		// A second turn of NOVA's planner: its row holds the new total, once.
		const was = (await rowOf(pN))?.at ?? "";
		const s = await d.command(
			"session.send",
			{ sessionId: pN, text: "USAGE 1 2 3 4\nCOST 0.1" },
			undefined,
			"nova",
		);
		assert.equal(s.ok, true, s.error ?? "");
		await eventually(async () => {
			const list = await plannerUsageOf(w.http);
			assert.equal(list.length, 2, JSON.stringify(list));
			const n = list.find((p) => p.session === pN);
			assert.deepEqual(n?.tokens, tk(101, 52, 853, 14));
			assert.ok(nearUsd(n?.usd, 0.3), `NOVA planner usd ${n?.usd}`);
			assert.ok(Date.parse(n?.at ?? "") >= Date.parse(was), "at moved on");
		});

		// The same report again, as a frame from NOVA's slot: nothing added.
		const before = JSON.stringify(await plannerUsageOf(w.http));
		const n = (await rowOf(pN)) as NonNullable<
			Awaited<ReturnType<typeof rowOf>>
		>;
		await w.relay.onTicket?.(
			{
				t: "ticket",
				rid: "again",
				session: pN,
				op: "planner.usage",
				args: {
					usd: n.usd,
					tokens: n.tokens,
					at: n.at,
					turns: n.turns,
					peakContext: n.peakContext,
				},
			},
			"nova",
		);
		assert.equal(JSON.stringify(await plannerUsageOf(w.http)), before);
	});
});
