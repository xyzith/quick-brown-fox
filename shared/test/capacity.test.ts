import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	ALL_CAPS,
	accountQuota,
	agentsFor,
	type Blocker,
	graceWait,
	HOLD_MS,
	handlesRepo,
	heldUntil,
	isPending,
	isRunnerLimits,
	latestWindows,
	OFFLINE_GRACE_MS,
	parseHubToBrowserFrame,
	pendingOn,
	type QuotaReport,
	type RunnerState,
	rejectedUntil,
	resetText,
	resumesWork,
	runningOn,
	runsTicket,
	sameAccountAs,
	standbyFor,
	startBlock,
	startBlockText,
	type Ticket,
	takesTicket,
	takesWork,
} from "../src/index.ts";
import { refs } from "./fixtures/refs.ts";
import { TEST_REPOS } from "./fixtures/repos.ts";

const T = (id: number, o: Partial<Ticket> = {}): Ticket => ({
	id,
	title: `t${id}`,
	repo: TEST_REPOS[0].name,
	story: "s",
	acceptance: [],
	status: "ready",
	weight: "light",
	priority: "medium",
	decisions: [],
	followups: [],
	manualSteps: [],
	tests: {},
	sessions: [],
	createdAt: "2026-01-01T00:00:00Z",
	updatedAt: "2026-01-01T00:00:00Z",
	...o,
});
const run = (id: number, on?: "nova" | "rho") =>
	T(id, { status: "running", ...(on && { ranOn: on }) });
const q = (u: number, o: Partial<QuotaReport> = {}): QuotaReport => ({
	ok: true,
	windows: { five_hour: { utilization: u, resetsAt: 1000 } },
	thresholds: { five_hour: 0.8, seven_day: 0.9 },
	...o,
});
const time = (ms: number) => `@${ms}`;

/** The names of the two runners most tests use. */
const NAME = (id: string) => ({ nova: "NOVA", rho: "Rho" })[id] ?? id;

const LIMITS = { five_hour: 0.8, seven_day: 0.9 };

describe("runner limits and the start check (#54)", () => {
	test("limits are whole numbers 1–5 for any runners (FOX-106)", () => {
		assert.ok(isRunnerLimits({ nova: 1, rho: 5 }));
		assert.ok(isRunnerLimits({ nova: 2 }));
		assert.ok(isRunnerLimits({ nova: 2, rho: 1, lab: 3 }));
		assert.ok(isRunnerLimits({}));
		for (const bad of [
			{ nova: 0, rho: 1 },
			{ nova: 6, rho: 1 },
			{ nova: 2.5, rho: 1 },
			{ "Not an id": 1 },
			null,
			[1, 2],
		])
			assert.equal(isRunnerLimits(bad), false, JSON.stringify(bad));
	});

	test("a running ticket counts on its ranOn only, the same for every role", () => {
		const list = [run(1, "nova"), run(2, "rho"), run(3), T(4)];
		assert.deepEqual(
			runningOn(list, "nova").map((t) => t.id),
			[1],
		);
		assert.deepEqual(
			runningOn(list, "rho").map((t) => t.id),
			[2],
		);
	});

	test("full: N running on that runner at limit N", () => {
		const list = [run(1, "nova"), run(2, "nova")];
		assert.deepEqual(startBlock("nova", undefined, 2, list, 0), {
			kind: "full",
			runner: "nova",
			running: [1, 2],
			held: [],
			limit: 2,
		});
		assert.equal(startBlock("rho", undefined, 1, list, 0), undefined);
		assert.equal(
			startBlockText(
				startBlock("nova", undefined, 2, list, 0) as never,
				NAME,
				time,
			),
			"NOVA is at its limit (2/2)",
		);
	});

	test("quota gate shut by use blocks until its reset; shut only for a resume does not", () => {
		const shut = q(0.85, { ok: false, resetsAt: 1000, reason: "five_hour" });
		assert.deepEqual(startBlock("nova", shut, 3, [], 999), {
			kind: "quota",
			runner: "nova",
			resetsAt: 1000,
		});
		assert.equal(startBlock("nova", shut, 3, [], 1000), undefined);
		const rejected = { ok: false, resetsAt: 500, reason: "rejected" };
		assert.equal(startBlock("nova", rejected, 3, [], 0)?.kind, "quota");
		const resume = q(0.1, { ok: false, resetsAt: 2000, reason: "resume" });
		assert.equal(startBlock("nova", resume, 3, [], 0), undefined);
		// The runner names a use reason whenever one blocks, even when a
		// resume ends later (runner/src/quota.ts quotaGate).
		const both = q(0.85, { ok: false, resetsAt: 2000, reason: "five_hour" });
		assert.deepEqual(startBlock("nova", both, 3, [], 1500), {
			kind: "quota",
			runner: "nova",
			resetsAt: 2000,
		});
		assert.equal(
			startBlockText(startBlock("nova", shut, 3, [], 0) as never, NAME, time),
			"Quota paused, resets at @1000",
		);
	});

	test("estimate from bookings: what running tickets have not spent yet, and this one's whole booking (FOX-196)", () => {
		const booked = (usd: number, o: Partial<Ticket> = {}) =>
			T(9, { booking: { usd, by: "owner" }, ...o });
		const at = (u: number, fiveHourTotal = 100) => q(u, { fiveHourTotal });
		const running = (usd: number, costUsd: number) =>
			booked(usd, { id: 1, status: "running", ranOn: "nova", costUsd });
		const start = (
			quota: QuotaReport | undefined,
			others: Ticket[],
			self: Ticket,
		) => startBlock("nova", quota, 5, others, 0, self);
		// 49 + 10 (half of 20, not 20 - 12) + 20 = 79; 50 + 15 + 20 = 85.
		assert.equal(start(at(0.49), [running(20, 12)], booked(20)), undefined);
		const b = start(at(0.5), [running(20, 5)], booked(20));
		assert.equal(b?.kind, "estimate");
		assert.match(
			startBlockText(b as never, NAME, time),
			/5h at 50%, 1 running still reserve 15%, this ticket needs 20%/,
		);
		// More spent than booked still reserves half the booking (FOX-350).
		assert.equal(start(at(0.49), [running(20, 90)], booked(20)), undefined);
		assert.equal(
			start(at(0.5), [running(20, 90)], booked(20))?.kind,
			"estimate",
		);
		// One ticket counts at most half the threshold.
		assert.equal(start(at(0), [], booked(500)), undefined);
		assert.equal(start(at(0.4), [], booked(500))?.kind, "estimate");
		// Also once it runs: 40% less the 30 it spent, at least half of the 40%.
		const big = start(at(0.6), [running(200, 30)], booked(20));
		assert.match(
			startBlockText(big as never, NAME, time),
			/1 running still reserve 20%/,
		);
		// No total, or no booking: 20%.
		assert.equal(start(q(0.5), [], booked(500)), undefined);
		assert.equal(start(q(0.6), [], booked(1))?.kind, "estimate");
		assert.equal(start(at(0.6), [], T(9))?.kind, "estimate");
		// The history's baseline counts like a booking.
		assert.equal(
			start(
				at(0.6),
				[],
				T(9, { bookingBaseline: { usd: 5, tickets: 9, basis: "class" } }),
			),
			undefined,
		);
	});

	test("a running ticket reserves at least half its booking, also while its test job waits (FOX-350)", () => {
		const booked = (id: number, o: Partial<Ticket>) =>
			T(id, { booking: { usd: 20, by: "owner" }, ...o });
		const spent = (costUsd: number, o: Partial<Ticket> = {}) =>
			booked(1, { status: "running", ranOn: "nova", costUsd, ...o });
		const waitingTest = {
			job: "j",
			kind: "e2e" as const,
			runners: ["rho"],
			since: "2026-12-20T00:00:00Z",
		};
		const start = (use: number, limit: number, running: Ticket) =>
			startBlock(
				"nova",
				q(use, { fiveHourTotal: 100, thresholds: { five_hour: 0.9 } }),
				limit,
				[running],
				0,
				booked(9, {}),
			);
		const text = (b: ReturnType<typeof start>) =>
			b && startBlockText(b, NAME, time);
		assert.match(
			text(start(0.65, 3, spent(30))) ?? "",
			/5h at 65%, 1 running still reserve 10%, this ticket needs 20%/,
		);
		assert.match(
			text(start(0.65, 3, spent(2, { waitingTest }))) ?? "",
			/5h at 65%, 1 running still reserve 18%, this ticket needs 20%/,
		);
		assert.equal(start(0.1, 1, spent(2))?.kind, "full");
		assert.equal(start(0.1, 1, spent(2, { waitingTest })), undefined);
	});

	test("estimate: 5h use + 20% per running ticket (both runners) + 20% reaching the threshold", () => {
		const two = [run(1, "nova"), run(2, "rho")];
		assert.deepEqual(startBlock("nova", q(0.35), 3, two, 0), {
			kind: "estimate",
			runner: "nova",
			utilization: 0.35,
			running: 2,
			reserved: 0.4,
			needed: 0.2,
			threshold: 0.8,
		});
		assert.equal(
			startBlockText(
				startBlock("nova", q(0.35), 3, two, 0) as never,
				NAME,
				time,
			),
			"Estimated quota too low (5h at 35%, 2 running still reserve 40%, this ticket needs 20%)",
		);
		// A fresh window: 2 running → 0.6, starts; 3 running → 0.8, does not.
		assert.equal(startBlock("nova", q(0), 5, two, 0), undefined);
		const three = [...two, run(3, "nova")];
		assert.equal(startBlock("nova", q(0), 5, three, 0)?.kind, "estimate");
		// A window past its reset counts as 0.
		assert.equal(startBlock("nova", q(0.35), 3, two, 1000), undefined);
		// No report at all: use 0, the default threshold 0.8.
		assert.equal(startBlock("nova", undefined, 5, two, 0), undefined);
		assert.equal(startBlock("nova", undefined, 5, three, 0)?.kind, "estimate");
		// The runner's own threshold counts.
		assert.equal(
			startBlock(
				"nova",
				q(0.35, { thresholds: { five_hour: 0.99 } }),
				3,
				two,
				0,
			),
			undefined,
		);
	});

	test("the runner frame carries each runner's limit and the order; bad ones are dropped", () => {
		const runner = (limit: unknown) => ({
			id: "nova",
			name: "NOVA",
			online: false,
			limit,
			quota: { ok: true, thresholds: { five_hour: 0.8, x: "y" } },
		});
		const f = parseHubToBrowserFrame(
			JSON.stringify({
				t: "runner",
				runners: [runner(2)],
				order: ["nova"],
				agentOrder: [],
			}),
		);
		assert.deepEqual(f, {
			t: "runner",
			runners: [
				{
					id: "nova",
					name: "NOVA",
					online: false,
					quota: { ok: true, thresholds: { five_hour: 0.8 } },
					limit: 2,
					caps: { ...ALL_CAPS },
					agents: [],
				},
			],
			order: ["nova"],
			agentOrder: [],
		});
		for (const bad of [
			{ t: "runner", runners: [runner(9)], order: ["nova"], agentOrder: [] },
			{ t: "runner", runners: [runner(2)], order: "nova", agentOrder: [] },
			{ t: "runner", runners: [runner(2)], order: ["nova"] },
		])
			assert.equal(parseHubToBrowserFrame(JSON.stringify(bad)), undefined);
	});
});

test("agentsFor: the whole order, or only the agent (else the runner) it ran on (FOX-178)", () => {
	const order = [
		{ runner: "rho", agent: "a" },
		{ runner: "nova", agent: "b" },
		{ runner: "rho", agent: "c" },
	];
	assert.deepEqual(agentsFor(T(1), order), order);
	assert.deepEqual(agentsFor(T(1, { ranOn: "rho", agent: "c" }), order), [
		{ runner: "rho", agent: "c" },
	]);
	assert.deepEqual(agentsFor(T(1, { ranOn: "rho" }), order), [
		order[0],
		order[2],
	]);
	assert.deepEqual(agentsFor(T(1, { ranOn: "gone" }), order), [
		{ runner: "gone" },
	]);
});

describe("offline grace and the account's quota (FOX-56)", () => {
	const G = OFFLINE_GRACE_MS;
	const states =
		(s: Partial<Record<string, RunnerState>>) =>
		(id: string): RunnerState =>
			s[id] ?? { online: false };

	test("a ticket without ranOn waits for a paired runner earlier in the order, offline under the grace", () => {
		const rho = { online: true, autoStart: true };
		const off = (since: number) =>
			states({ nova: { online: false, offSince: since }, rho });
		const t = T(1);
		assert.equal(
			graceWait(t, off(0), TEST_REPOS, refs("nova", "rho"), G - 1),
			"nova",
		);
		assert.equal(
			graceWait(t, off(0), TEST_REPOS, refs("nova", "rho"), G),
			undefined,
		);
		// No pairing record: offSince unset, nobody to wait for.
		assert.equal(
			graceWait(t, states({ rho }), TEST_REPOS, refs("nova", "rho"), 5),
			undefined,
		);
		// The Rho first and online: it is the ticket's runner, nothing to wait for.
		assert.equal(
			graceWait(t, off(0), TEST_REPOS, refs("rho", "nova"), 5),
			undefined,
		);
		// ranOn decides by itself.
		assert.equal(
			graceWait(
				T(2, { ranOn: "rho" }),
				off(0),
				TEST_REPOS,
				refs("nova", "rho"),
				5,
			),
			undefined,
		);
		// An offline Rho first that could not run it (its self-check skips
		// the repo) is passed over; NOVA the same way (FOX-59).
		const rhoOff = states({
			rho: { online: false, offSince: 0, env: { repos: { fox: "x" } } },
			nova: { online: true },
		});
		assert.equal(
			graceWait(t, rhoOff, TEST_REPOS, refs("rho", "nova"), 5),
			undefined,
		);
		const novaOff = states({
			nova: { online: false, offSince: 0, env: { repos: { fox: "x" } } },
			rho: { online: true },
		});
		assert.equal(
			graceWait(t, novaOff, TEST_REPOS, refs("nova", "rho"), 5),
			undefined,
		);
		// A runner that reported an off-list path it does not have is passed
		// over too (keyed by the ticket's repo, FOX-59 review).
		const old = T(9, { repo: "/old/x" });
		const noOld = states({
			nova: { online: false, offSince: 0, env: { repos: { "/old/x": "x" } } },
			rho: { online: true },
		});
		assert.equal(
			graceWait(old, noOld, TEST_REPOS, refs("nova", "rho"), 5),
			undefined,
		);
		const rhoWait = states({
			rho: { online: false, offSince: 0 },
			nova: { online: true },
		});
		assert.equal(
			graceWait(t, rhoWait, TEST_REPOS, refs("rho", "nova"), 5),
			"rho",
		);
	});

	test("the Rho's standby names the offline runner before it, with its minutes and the grace", () => {
		const rho = { online: true, autoStart: true };
		const s = states({ nova: { online: false, offSince: 1000 }, rho });
		assert.deepEqual(
			standbyFor("rho", s, refs("nova", "rho"), 1000 + 12 * 60_000),
			{
				for: "nova",
				offMs: 12 * 60_000,
				graceMs: G,
			},
		);
		assert.equal(
			standbyFor("rho", s, refs("nova", "rho"), 1000 + G),
			undefined,
		);
		// A paused Rho takes nothing when the grace ends: no standby to show.
		const paused = states({
			nova: { online: false, offSince: 1000 },
			rho: { online: true, autoStart: false },
		});
		assert.equal(
			standbyFor("rho", paused, refs("nova", "rho"), 2000),
			undefined,
		);
		const noClaude = states({
			nova: { online: false, offSince: 1000 },
			rho: { online: true, env: { claude: "missing" } },
		});
		assert.equal(
			standbyFor("rho", noClaude, refs("nova", "rho"), 2000),
			undefined,
		);
		const shut = states({
			nova: { online: false, offSince: 1000 },
			rho: { online: true, quota: { ok: false, resetsAt: 9000 } },
		});
		assert.equal(standbyFor("rho", shut, refs("nova", "rho"), 2000), undefined);
		assert.equal(standbyFor("rho", s, refs("rho", "nova"), 2000), undefined);
		// Any role later in the order waits the same way (FOX-59).
		const novaWaits = states({
			rho: { online: false, offSince: 1000 },
			nova: { online: true, autoStart: true },
		});
		assert.deepEqual(
			standbyFor("nova", novaWaits, refs("rho", "nova"), 61_000),
			{
				for: "rho",
				offMs: 60_000,
				graceMs: G,
			},
		);
		assert.equal(
			standbyFor(
				"rho",
				states({ nova: { online: false, offSince: 0 } }),
				refs("nova", "rho"),
				1,
			),
			undefined,
		);
		const frame = (standby: unknown) =>
			JSON.stringify({
				t: "runner",
				order: ["nova", "rho"],
				agentOrder: [],
				runners: [
					{ id: "nova", name: "NOVA", online: false, limit: 1 },
					{ id: "rho", name: "Rho", online: true, limit: 1, standby },
				],
			});
		const f = parseHubToBrowserFrame(
			frame({ for: "nova", offMs: 5, graceMs: G }),
		);
		assert.deepEqual(f?.t === "runner" && f.runners[1].standby, {
			for: "nova",
			offMs: 5,
			graceMs: G,
		});
		const bad = parseHubToBrowserFrame(
			frame({ for: "X!", offMs: 5, graceMs: G }),
		);
		assert.equal(bad?.t === "runner" && bad.runners[1].standby, undefined);
	});

	test("latest windows: past resets dropped, the later window wins, within one window the higher use", () => {
		const w = (u: number, at: number) => ({
			ok: true,
			windows: { five_hour: { utilization: u, resetsAt: at } },
		});
		assert.deepEqual(latestWindows([w(0.9, 100), w(0.1, 100)], 50), {
			five_hour: { utilization: 0.9, resetsAt: 100 },
		});
		assert.deepEqual(latestWindows([w(0.9, 100), w(0.1, 200)], 50), {
			five_hour: { utilization: 0.1, resetsAt: 200 },
		});
		assert.deepEqual(latestWindows([w(0.9, 100), undefined], 100), {});
	});

	test("a runner's gate takes the account's windows against the account's thresholds (FOX-197)", () => {
		const nova = q(0.9, { ok: false, resetsAt: 1000, reason: "five_hour" });
		const rhoOwn = q(0.1);
		const rho = accountQuota(rhoOwn, [nova, rhoOwn], LIMITS, 500);
		assert.equal(rho?.ok, false);
		assert.equal(rho?.resetsAt, 1000);
		assert.equal(rho?.reason, "five_hour");
		assert.equal(rho?.windows?.five_hour?.utilization, 0.9);
		assert.equal(startBlock("rho", rho, 1, [], 500)?.kind, "quota");
		// Past the reset: open, and the estimate sees no use.
		const later = accountQuota(rhoOwn, [nova, rhoOwn], LIMITS, 1000);
		assert.deepEqual(later, { ok: true, thresholds: LIMITS });
		// Raised, the same use passes, though the report still says it does not.
		const lax = { ...LIMITS, five_hour: 0.95 };
		assert.equal(accountQuota(nova, [nova], lax, 500)?.ok, true);
		assert.deepEqual(accountQuota(nova, [nova], lax, 500)?.thresholds, lax);
		// Lowered, a report that says ok is shut.
		const strict = { ...LIMITS, five_hour: 0.05 };
		assert.equal(
			accountQuota(rhoOwn, [rhoOwn], strict, 500)?.reason,
			"five_hour",
		);
		// Its own window counts beside the account's later one, as in its own gate.
		const next = { five_hour: { utilization: 0.1, resetsAt: 2000 } };
		const both = accountQuota(
			nova,
			[nova, { ok: true, windows: next }],
			LIMITS,
			500,
		);
		assert.deepEqual([both?.ok, both?.resetsAt], [false, 1000]);
		// A use block wins over its own pending resume; the resume stays once that ends.
		const resume = q(0.1, { ok: false, resetsAt: 5000, reason: "resume" });
		assert.equal(
			accountQuota(resume, [nova, resume], LIMITS, 500)?.reason,
			"five_hour",
		);
		assert.equal(
			accountQuota(resume, [nova, resume], LIMITS, 1500)?.reason,
			"resume",
		);
		assert.equal(accountQuota(undefined, [], LIMITS, 0), undefined);
	});
});

describe("a blocked ticket's held place (FOX-73)", () => {
	const NOW = Date.parse("2026-01-01T12:00:00Z");
	const q5 = (u: number, o: Partial<QuotaReport> = {}) =>
		q(u, {
			windows: { five_hour: { utilization: u, resetsAt: NOW + 3_600_000 } },
			...o,
		});
	const ago = (ms: number) => new Date(NOW - ms).toISOString();
	const blocker = (by: string, at: string) => ({
		at,
		by,
		where: "w",
		tried: "",
		need: "n",
	});
	const held = (id: number, o: Partial<Ticket> = {}) =>
		T(id, {
			status: "blocked",
			ranOn: "nova",
			blocker: blocker("sess-1", ago(60_000)),
			...o,
		});

	test("held while blocked by its session, or answered and not started, until blocker.at + HOLD_MS", () => {
		const end = NOW - 60_000 + HOLD_MS;
		assert.equal(HOLD_MS, 3_600_000);
		assert.equal(heldUntil(held(1), NOW), end);
		assert.equal(heldUntil(held(1, { status: "ready" }), NOW), end);
		assert.equal(heldUntil(held(1), end), undefined, "ends at its end");
		// An earlier hand-in does not stop a later blocker from holding.
		const before = { branch: "fox/x", head: "h", at: ago(120_000) };
		assert.equal(heldUntil(held(1, { delivery: before }), NOW), end);
		for (const o of [
			{ status: "running" as const },
			{ status: "cancelled" as const },
			{ status: "review" as const },
			{ ranOn: undefined },
			{ blocker: undefined },
			{ blocker: blocker("runner", ago(60_000)) },
			// Handed in after its blocker, then sent back (退回重做).
			{
				status: "ready" as const,
				delivery: { branch: "fox/x", head: "h", at: ago(30_000) },
			},
		])
			assert.equal(heldUntil(held(1, o), NOW), undefined, JSON.stringify(o));
	});

	test("a held ticket counts against its runner's limit and in the estimate; listed as held", () => {
		const list = [held(1), run(2, "nova")];
		assert.deepEqual(startBlock("nova", undefined, 2, list, NOW), {
			kind: "full",
			runner: "nova",
			running: [2, 1],
			held: [1],
			limit: 2,
		});
		assert.equal(startBlock("rho", undefined, 1, list, NOW), undefined);
		// 0.4 + 0.2 × (1 running + 1 held + this one) ≥ 0.8.
		assert.equal(startBlock("nova", q5(0.4), 3, list, NOW)?.kind, "estimate");
		// Its hold over, it counts no more.
		const over = [
			held(1, { blocker: blocker("s", ago(HOLD_MS)) }),
			run(2, "nova"),
		];
		assert.equal(startBlock("nova", undefined, 2, over, NOW), undefined);
	});

	test("the held ticket itself starts on its own place, the estimate already counting it", () => {
		const a = held(1, { status: "ready" });
		const list = [a, run(2, "nova")];
		assert.equal(startBlock("nova", undefined, 2, list, NOW, a), undefined);
		assert.equal(startBlock("nova", q5(0.4), 3, list, NOW, a), undefined);
		// Not past its limit; a quota gate shut by use no longer holds it
		// (FOX-120: an answered blocker is a 續工).
		assert.equal(startBlock("nova", undefined, 1, list, NOW, a)?.kind, "full");
		assert.equal(
			startBlock(
				"nova",
				q5(0.85, { ok: false, resetsAt: NOW + 1 }),
				3,
				list,
				NOW,
				a,
			),
			undefined,
		);
		// Another ready one is held off by the estimate.
		const b = T(3);
		assert.equal(
			startBlock("nova", q5(0.4), 3, [...list, b], NOW, b)?.kind,
			"estimate",
		);
	});
});

describe("a 續工 past the quota gate (FOX-120)", () => {
	const NOW = Date.parse("2026-01-01T12:00:00Z");
	const ago = (ms: number) => new Date(NOW - ms).toISOString();
	// Answered long ago: no held place, only the 續工 rule.
	const resumed = (o: Partial<Ticket> = {}) =>
		T(1, {
			ranOn: "nova",
			sessions: ["sess-1"],
			blocker: {
				at: ago(5 * HOLD_MS),
				by: "sess-1",
				where: "w",
				tried: "",
				need: "n",
			},
			...o,
		});
	const shut = (o: Partial<QuotaReport> = {}): QuotaReport => ({
		ok: false,
		resetsAt: NOW + 3 * 86_400_000,
		reason: "seven_day",
		windows: {
			five_hour: { utilization: 0.7, resetsAt: NOW + 3_600_000 },
			seven_day: { utilization: 0.95, resetsAt: NOW + 3 * 86_400_000 },
		},
		...o,
	});

	test("a 續工: ready, ran, its session's blocker answered, not handed in or reassigned since", () => {
		assert.equal(resumesWork(resumed()), true);
		for (const o of [
			{ status: "blocked" as const },
			{ ranOn: undefined },
			{ blocker: undefined },
			{ blocker: { ...(resumed().blocker as Blocker), by: "runner" } },
			{ delivery: { branch: "fox/x", head: "h", at: ago(1000) } },
			{
				handover: { from: "rho", to: "nova", at: ago(1000), sessions: [] },
			},
		])
			assert.equal(resumesWork(resumed(o)), false, JSON.stringify(o));
	});

	test("starts past a use block and the estimate; the limit and a rejected window still hold it", () => {
		const t = resumed();
		assert.equal(startBlock("nova", shut(), 1, [t], NOW, t), undefined);
		// Another runner is not its own: the usual rules.
		assert.equal(startBlock("rho", shut(), 1, [t], NOW, t)?.kind, "quota");
		assert.deepEqual(
			startBlock(
				"nova",
				shut(),
				1,
				[t, T(2, { status: "running", ranOn: "nova" })],
				NOW,
				t,
			)?.kind,
			"full",
		);
		const until = NOW + 7_200_000;
		assert.deepEqual(
			startBlock("nova", shut({ rejectedUntil: until }), 1, [t], NOW, t),
			{ kind: "quota", runner: "nova", resetsAt: until },
		);
		// Past that reset, it goes.
		assert.equal(
			startBlock("nova", shut({ rejectedUntil: until }), 1, [t], until, t),
			undefined,
		);
		// A runner from before FOX-120 says rejected only as its reason.
		assert.equal(
			rejectedUntil({ ok: false, resetsAt: until, reason: "rejected" }, NOW),
			until,
		);
		// A never-started ticket and a sent-back one keep today's rules.
		for (const other of [
			T(3),
			resumed({ id: 3, delivery: { branch: "b", head: "h", at: ago(1000) } }),
		])
			assert.equal(
				startBlock("nova", shut(), 1, [t, other], NOW, other)?.kind,
				"quota",
			);
	});

	test("the scheduler's takesWork lets a 續工 past a shut gate, not past auto-start off", () => {
		const r: RunnerState = { online: true, autoStart: true, quota: shut() };
		assert.equal(takesWork(r, NOW), false);
		assert.equal(takesWork(r, NOW, resumed()), true);
		assert.equal(takesWork(r, NOW, T(2)), false);
		assert.equal(takesWork({ ...r, autoStart: false }, NOW, resumed()), false);
	});

	test("the account's gate carries any runner's rejection", () => {
		const until = NOW + 7_200_000;
		const other: QuotaReport = {
			ok: false,
			resetsAt: until,
			reason: "rejected",
		};
		assert.equal(
			accountQuota({ ok: true }, [other], LIMITS, NOW)?.rejectedUntil,
			until,
		);
		assert.equal(
			accountQuota({ ok: true }, [{ ok: true }], LIMITS, NOW)?.rejectedUntil,
			undefined,
		);
		// FOX-197: no threshold lets a rejected window through.
		const all = { five_hour: 1, seven_day: 1 };
		assert.equal(accountQuota(other, [other], all, NOW)?.reason, "rejected");
	});

	test("startBlockText gives a reset on a later day with its date", () => {
		// From the real clock: resetText adds the year when it is not this one.
		const later = Date.now() + 3 * 86_400_000;
		const text = startBlockText(
			{ kind: "quota", runner: "nova", resetsAt: later },
			(id) => id,
		);
		assert.equal(text, `Quota paused, resets at ${resetText(later)}`);
		assert.match(text, /\d+\/\d+ \d\d:\d\d$/);
	});
});

describe("quota per Claude account (FOX-107)", () => {
	const states: Record<string, RunnerState> = {
		nova: { online: true, account: "x" },
		rho: { online: true, account: "y" },
		lab: { online: false, account: "x" },
		old: { online: true },
	};
	const runner = (id: string) => states[id] ?? { online: false };

	test("sameAccountAs groups runners by account; those with none are one group", () => {
		const x = sameAccountAs(runner, "nova");
		assert.deepEqual(
			["nova", "rho", "lab", "old", "gone"].map((id) => x(id)),
			[true, false, true, false, false],
		);
		const none = sameAccountAs(runner, "old");
		assert.deepEqual(
			["old", "gone", "nova"].map((id) => none(id)),
			[true, true, false],
		);
	});

	test("the estimate counts only running and held tickets of the starting runner's account", () => {
		// 0.2 used, two running on the other account: 0.2 + 0.2 < 0.8.
		const list = [run(1, "rho"), run(2, "rho")];
		const mine = sameAccountAs(runner, "nova");
		assert.equal(startBlock("nova", q(0.2), 3, list, 0, T(9), mine), undefined);
		// Counted as one account (the default), the same tickets stop it.
		assert.equal(
			startBlock("nova", q(0.2), 3, list, 0, T(9))?.kind,
			"estimate",
		);
		// A running ticket of its own account counts, as does one with no runner.
		const ours = [run(1, "nova"), T(2, { status: "running" }), run(3, "rho")];
		assert.equal(
			startBlock("nova", q(0.2), 5, ours, 0, T(9), mine)?.kind,
			"estimate",
		);
	});
});

describe("repos a runner does not handle (FOX-149)", () => {
	const up: RunnerState = {
		online: true,
		autoStart: true,
		caps: { ...ALL_CAPS },
	};
	const off: RunnerState = { ...up, repoOff: [TEST_REPOS[0].name] };
	test("a ticket that ran nowhere skips it; one that ran there still waits for it", () => {
		assert.equal(handlesRepo(up, TEST_REPOS[0].name), true);
		assert.equal(handlesRepo(off, TEST_REPOS[0].name), false);
		assert.equal(handlesRepo(off, "other-repo"), true);
		assert.equal(runsTicket("rho", T(1), off, TEST_REPOS), false);
		assert.equal(
			runsTicket("rho", T(1, { repo: "other-repo" }), off, []),
			true,
		);
		assert.equal(
			runsTicket("rho", T(1, { ranOn: "rho" }), off, TEST_REPOS),
			true,
		);
	});
	test("the runner frame keeps a well-formed repoOff, drops a bad one", () => {
		const frame = (repoOff: unknown) =>
			parseHubToBrowserFrame(
				JSON.stringify({
					t: "runner",
					order: ["rho"],
					agentOrder: [],
					runners: [
						{ id: "rho", name: "Rho", online: true, limit: 1, repoOff },
					],
				}),
			);
		const view = (f: ReturnType<typeof frame>) =>
			f?.t === "runner" ? f.runners[0] : undefined;
		assert.deepEqual(view(frame(["a", "b"]))?.repoOff, ["a", "b"]);
		assert.equal(view(frame([1]))?.repoOff, undefined);
		assert.equal(view(frame(""))?.repoOff, undefined);
	});
});

describe("a ticket waiting for its test job (FOX-161)", () => {
	test("does not count on its runner until the job ended (due), but in the estimate (FOX-350)", () => {
		const w = {
			job: "j",
			kind: "e2e" as const,
			runners: ["nova"],
			since: "2026-12-20T00:00:00Z",
		};
		const list = [
			run(1, "rho"),
			{ ...run(2, "rho"), waitingTest: w },
			{ ...run(3, "rho"), waitingTest: { ...w, due: true } },
		];
		assert.deepEqual(
			runningOn(list, "rho").map((t) => t.id),
			[1, 3],
		);
		assert.equal(startBlock("rho", undefined, 3, list, 0)?.kind, "estimate");
		assert.equal(startBlock("rho", undefined, 3, list.slice(1), 0), undefined);
	});

	test("is pending on its runner until the job ended (FOX-170)", () => {
		const w = {
			job: "j",
			kind: "e2e" as const,
			runners: ["nova"],
			since: "2026-12-20T00:00:00Z",
		};
		const list = [
			run(1, "rho"),
			{ ...run(2, "rho"), waitingTest: w },
			{ ...run(3, "rho"), waitingTest: { ...w, due: true } },
			{ ...run(4, "nova"), waitingTest: w },
		];
		assert.deepEqual(
			list.map((t) => isPending(t)),
			[false, true, false, true],
		);
		assert.deepEqual(
			pendingOn(list, "rho").map((t) => t.id),
			[2],
		);
		assert.deepEqual(pendingOn(list, "lab"), []);
	});
});

test("art tickets go by the art switch alone, the others by Tickets (FOX-176)", () => {
	const art = T(1, { kind: "art" });
	const takes = (o: Partial<RunnerState>, t: Ticket) =>
		takesTicket({ online: true, limit: 1, ...o } as RunnerState, t);
	const off = { ...ALL_CAPS, tickets: false };
	assert.equal(takes({ caps: ALL_CAPS }, art), false);
	assert.equal(takes({ caps: ALL_CAPS }, T(2)), true);
	assert.equal(takes({ caps: off, art: true }, art), true);
	assert.equal(takes({ caps: off, art: true }, T(2)), false);
});
