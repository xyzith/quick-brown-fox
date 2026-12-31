import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	type AgentRef,
	CONFLICT_AUTH_TYPE,
	DEFAULT_STOP_THRESHOLDS,
	type Reservation,
	type RunnerState,
	type StartTicketFrame,
	type Ticket,
	targetOf,
	thresholdShares,
} from "@fox/shared";
import { nextTicket, Scheduler } from "../src/scheduler.ts";
import {
	type RunnerBoard,
	startBlockOf,
	waitReasons,
} from "../web/src/ticket-util.ts";
import { agent as agentView, board, runner } from "./fixtures/board.ts";
import { T } from "./fixtures/relay.ts";

const NOW = Date.parse("2026-01-01T12:00:00Z");
const RESET = NOW + 3_600_000;
const A: AgentRef = { runner: "nova", agent: "a" };
const B: AgentRef = { runner: "nova", agent: "b" };

/** A $100 total, so $1 is 1%. */
const quota = (use: number) => ({
	ok: true,
	thresholds: thresholdShares(DEFAULT_STOP_THRESHOLDS),
	fiveHourTotal: 100,
	windows: { five_hour: { utilization: use, resetsAt: RESET } },
});
const agent = (id: string, use: number, o: Partial<RunnerState> = {}) => ({
	online: true,
	autoStart: true,
	account: id,
	quota: quota(use),
	...o,
});
const world =
	(agents: Record<string, RunnerState>) =>
	(_id: string, a?: string): RunnerState =>
		agents[a ?? Object.keys(agents)[0]];
const ticket = (
	id: number,
	usd: number,
	priority: Ticket["priority"],
	o: Partial<Ticket> = {},
): Ticket => ({
	...T(id, "ready", `2026-01-01T00:00:0${id}Z`, priority),
	bookingBaseline: { usd, tickets: 10, basis: "class" },
	...o,
});
const running = ticket(9, 35, "medium", {
	status: "running",
	ranOn: "nova",
	agent: "a",
});
const big = ticket(1, 30, "high");
const small = ticket(2, 5, "medium");
const next = (
	list: Ticket[],
	agents: Record<string, RunnerState> = { a: agent("a", 0.3) },
	limit = 3,
) =>
	nextTicket(
		list,
		world(agents),
		[],
		NOW,
		Object.keys(agents).map((id) => ({ runner: "nova", agent: id })),
		{ nova: limit },
	);

describe("an account reserved for a higher-priority ticket (FOX-204)", () => {
	test("kept from lower priorities, not from the same one", () => {
		assert.equal(next([running, big, small]), undefined);
		assert.deepEqual(next([running, big, { ...small, priority: "high" }]), {
			id: 2,
			...A,
		});
	});

	test("not once use + its booking reach the threshold", () => {
		const at = (use: number) =>
			next([{ ...running, costUsd: 30 }, big, small], { a: agent("a", use) });
		// 49 + 17.5 + 30 holds the big one, 49 + 30 would fit; 50 + 30 would not.
		assert.equal(at(0.49), undefined);
		assert.equal(at(0.5)?.id, 2);
	});

	test("one account per ticket: the first in the order that may still take it", () => {
		const both = { a: agent("a", 0.3), b: agent("b", 0.3) };
		const onB = { ...running, id: 8, agent: "b" };
		assert.deepEqual(next([running, onB, big, small], both, 5), {
			id: 2,
			...B,
		});
		// A cannot take it before the reset: B is the one kept.
		const spent = { a: agent("a", 0.6), b: agent("b", 0.3) };
		assert.deepEqual(next([onB, big, small], spent, 5), { id: 2, ...A });
	});

	test("nothing kept by a ticket that waits for a full machine, a shut gate, a pause or a prerequisite", () => {
		const bound = { ...big, ranOn: "nova", agent: "a" };
		// NOVA is full; the Rho, on the same account, has room for the small one.
		assert.deepEqual(
			nextTicket(
				[running, bound, small],
				() => agent("a", 0.3),
				[],
				NOW,
				[A, { runner: "rho" }],
				{ nova: 1, rho: 3 },
			),
			{ id: 2, runner: "rho" },
		);
		// Its agent is paused; another on the same account is not.
		const paused = agent("a", 0.3, { autoStart: false });
		assert.deepEqual(
			next([running, bound, small], { a: paused, b: agent("a", 0.3) }),
			{ id: 2, ...B },
		);
		const shut = { ok: false, resetsAt: RESET, reason: "seven_day" };
		const schedule = {
			tickets: [running, big],
			runner: () => agent("a", 0.3, { quota: { ...quota(0.3), ...shut } }),
			repos: [],
			order: [A],
			limits: { nova: 3 },
			now: NOW,
		};
		const kept: Reservation[] = [];
		assert.equal(targetOf(big, schedule, kept), undefined);
		assert.deepEqual(kept, []);
		assert.equal(next([running, { ...big, dependsOn: [9] }, small])?.id, 2);
	});

	test("a 續工, a held place and a conflict return go on, and a conflict return keeps nothing", () => {
		const ran = { ranOn: "nova", agent: "a", sessions: ["s"] };
		const blocker = (at: number) => ({
			at: new Date(at).toISOString(),
			by: "s",
			where: "x",
			tried: "",
			need: "y",
		});
		const answered = (at: number) => ({
			...small,
			...ran,
			blocker: blocker(at),
		});
		assert.equal(next([running, big, answered(NOW - 60_000)])?.id, 2);
		assert.equal(next([running, big, answered(NOW - 86_400_000)])?.id, 2);
		const authorization = { type: CONFLICT_AUTH_TYPE } as never;
		assert.equal(
			next([running, big, { ...small, ...ran, authorization }])?.id,
			2,
		);
		assert.equal(next([running, { ...big, authorization }, small])?.id, 2);
	});

	test("a ticket asked of an agent whose account gets reserved goes to the next agent", () => {
		let list = [running, small];
		let now = NOW;
		const sent: StartTicketFrame[] = [];
		const s = new Scheduler({
			tickets: () => list,
			runner: world({ a: agent("a", 0.3), b: agent("b", 0) }),
			send: (_to, f) => sent.push(f) > 0,
			order: () => [A, B],
			limits: () => ({ nova: 5 }),
			now: () => now,
		});
		assert.equal(s.evaluate(), 2);
		// The big one ran with a, so it waits there.
		list = [running, small, { ...big, ranOn: "nova", agent: "a" }];
		now += 1000;
		assert.equal(s.evaluate(), 2);
		assert.deepEqual(
			sent.map((f) => f.agent),
			["a", "b"],
		);
	});
});

describe("waitReasons names the ticket an account is kept for (FOX-204)", () => {
	const nova = (uses: Record<string, number>) =>
		board(
			runner(
				"nova",
				Object.entries(uses).map(([id, use]) =>
					agentView(id, { quota: quota(use) }),
				),
				{ limit: 3 },
			),
		);
	const list = [running, big, small];
	const texts = (r: RunnerBoard) =>
		waitReasons(small, r, list, [], NOW).map((w) => w.text);

	test("while no other account can take it; Start stays on", () => {
		const r = nova({ a: 0.3 });
		assert.deepEqual(texts(r), [
			"Waiting for FOX-1: higher priority, next to use this quota (a@example.com)",
		]);
		assert.equal(startBlockOf(small, r, list, [], NOW), undefined);
	});

	test("nothing when another account takes it", () => {
		assert.deepEqual(texts(nova({ a: 0.3, b: 0.6 })), []);
	});
});
