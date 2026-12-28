import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	type AgentRef,
	ALL_CAPS,
	HOLD_MS,
	type Repo,
	type RunnerId,
	type RunnerState,
	type StartTicketFrame,
	type Ticket,
} from "@fox/shared";
import { refs } from "../../shared/test/fixtures/refs.ts";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import { nextTicket as next2, Scheduler } from "../src/scheduler.ts";
import { T } from "./fixtures/relay.ts";

/** One ticket at a time on each runner (the tests from before #54's limits). */
const ONE = { nova: 1, rho: 1 };

/** NOVA in the given state (limit 1), no Rho; the ticket id only. */
const nextTicket = (list: Ticket[], nova: RunnerState, now?: number) =>
	next2(
		list,
		(id) => (id === "nova" ? nova : { online: false }),
		undefined,
		now,
		refs("nova", "rho"),
		ONE,
	)?.id;

const on = { online: true, autoStart: true };

describe("scheduler", () => {
	test("higher priority first, then earliest approved; a running ticket is never preempted (NOVA full at limit 1)", () => {
		const a = T(1, "ready", "2026-01-01T00:00:00Z", "medium");
		const b = T(2, "ready", "2026-01-02T00:00:00Z", "high");
		const c = T(3, "ready", "2025-12-31T00:00:00Z", "low");
		assert.equal(nextTicket([a, b, c], on), 2);
		assert.equal(nextTicket([a, c], on), 1);
		assert.equal(
			nextTicket([T(5, "ready", "2026-01-03T00:00:00Z", "high"), b], on),
			2,
		);
		// Stored before priorities: reads as medium.
		const legacy = { ...c, priority: undefined } as unknown as Ticket;
		assert.equal(nextTicket([legacy, a], on), 3);
		assert.equal(nextTicket([T(9, "running"), a, b], on), undefined);
	});

	test("a ready ticket holding a conflict grant goes to the runner it ran on, the Rho too (#35, FOX-68)", () => {
		const back = (ranOn: RunnerId) =>
			({
				...T(1, "ready", "2026-01-01T00:00:00Z", "high"),
				ranOn,
				authorization: { type: "ticket.authorize-conflict" },
			}) as unknown as Ticket;
		assert.equal(nextTicket([back("nova")], on), 1);
		assert.equal(nextTicket([back("nova")], { online: false }), undefined);
		const rhoOnly = (id: RunnerId): RunnerState =>
			id === "rho" ? on : { online: false };
		assert.deepEqual(next2([back("rho")], rhoOnly, TEST_REPOS), {
			id: 1,
			runner: "rho",
		});
		assert.equal(next2([back("nova")], rhoOnly, TEST_REPOS), undefined);
	});

	test("a ready ticket waits for its prerequisites (done only; review, cancelled or missing do not count); the next one goes first", () => {
		const a = T(1, "review");
		const b = { ...T(2, "ready", "2026-01-01T00:00:00Z"), dependsOn: [1] };
		const c = T(3, "ready", "2026-01-02T00:00:00Z");
		assert.equal(nextTicket([a, b, c], on), 3);
		assert.equal(nextTicket([a, b], on), undefined);
		assert.equal(nextTicket([{ ...a, status: "cancelled" }, b], on), undefined);
		assert.equal(nextTicket([b], on), undefined, "missing prerequisite");
		assert.equal(nextTicket([{ ...a, status: "done" }, b, c], on), 2);
	});

	test("earliest-approved ready ticket, only with the runner online, auto-start on, not full", () => {
		const list = [
			T(3, "ready", "2026-01-03T00:00:00Z"),
			T(2, "ready", "2026-01-02T00:00:00Z"),
			T(1, "draft"),
			T(4, "review"),
		];
		assert.equal(nextTicket(list, on), 2);
		assert.equal(nextTicket(list, { online: false }), undefined);
		assert.equal(nextTicket(list, { online: true }), undefined);
		assert.equal(
			nextTicket(list, { online: true, autoStart: false }),
			undefined,
		);
		assert.equal(nextTicket([...list, T(5, "running")], on), undefined);
		assert.equal(nextTicket([T(1, "blocked"), T(2, "done")], on), undefined);
		// One from before authorizations: still offered (the runner blocks it).
		assert.equal(nextTicket([T(9, "ready")], on), 9);
	});

	test("asks once per ticket until something changes or retryMs passes", () => {
		let now = 0;
		let list = [T(1, "ready", "a"), T(2, "ready", "b")];
		let runner: { online: boolean; autoStart?: boolean } = on;
		const sent: StartTicketFrame[] = [];
		const s = new Scheduler({
			order: () => refs("nova", "rho"),
			tickets: () => list,
			runner: (id) => (id === "nova" ? runner : { online: false }),
			send: (_to, f) => {
				if (!runner.online) return false;
				sent.push(f);
				return true;
			},
			limits: () => ONE,
			retryMs: 1000,
			now: () => now,
		});
		assert.equal(s.evaluate(), 1);
		assert.equal(s.evaluate(), undefined);
		now = 1500;
		assert.equal(s.evaluate(), 1);
		list = [T(1, "running"), T(2, "ready", "b")];
		assert.equal(s.evaluate(), undefined);
		list = [T(1, "review"), T(2, "ready", "b")];
		assert.equal(s.evaluate(), 2);
		runner = { online: false };
		assert.equal(s.evaluate(), undefined);
		runner = on;
		// Reconnected: asked again at once.
		assert.equal(s.evaluate(), 2);
		// Refused (blocked), then set ready again: asked again at once.
		list = [T(2, "blocked")];
		assert.equal(s.evaluate(), undefined);
		list = [T(2, "ready", "b")];
		assert.equal(s.evaluate(), 2);
		assert.deepEqual(
			sent.map((f) => f.ticket),
			[1, 1, 2, 2, 2],
		);
	});

	test("quota: no start while the runner's gate is closed; it opens at resetsAt without a new report", () => {
		const list = [T(1, "ready", "a")];
		const paused = {
			online: true,
			autoStart: true,
			quota: { ok: false, resetsAt: 1000, reason: "five_hour" },
		};
		assert.equal(nextTicket(list, paused, 999), undefined);
		assert.equal(nextTicket(list, paused, 1000), 1);
		assert.equal(nextTicket(list, { ...paused, quota: { ok: true } }, 0), 1);
		assert.equal(
			nextTicket(list, { ...paused, quota: { ok: false } }, 10 ** 15),
			undefined,
		);
	});

	test("the periodic re-run starts it once the quota pause ends", async () => {
		const sent: number[] = [];
		const resetsAt = Date.now() + 150;
		const s = new Scheduler({
			order: () => refs("nova", "rho"),
			tickets: () => [T(1, "ready", "a")],
			runner: (id) =>
				id === "nova"
					? { online: true, autoStart: true, quota: { ok: false, resetsAt } }
					: { online: false },
			send: (_to, f) => {
				sent.push(f.ticket);
				return true;
			},
			intervalMs: 50,
		});
		assert.equal(s.evaluate(), undefined);
		s.start();
		await new Promise((r) => setTimeout(r, 400));
		s.close();
		assert.deepEqual(sent, [1]);
	});

	test("a Rho quota pause ends by the periodic re-run too", async () => {
		const sent: RunnerId[] = [];
		const resetsAt = Date.now() + 150;
		const s = new Scheduler({
			order: () => refs("nova", "rho"),
			tickets: () => [T(1, "ready", "a")],
			repos: TEST_REPOS,
			runner: (id) =>
				id === "rho"
					? { online: true, autoStart: true, quota: { ok: false, resetsAt } }
					: { online: false },
			send: (to) => {
				sent.push(to);
				return true;
			},
			intervalMs: 50,
		});
		assert.equal(s.evaluate(), undefined);
		s.start();
		await new Promise((r) => setTimeout(r, 400));
		s.close();
		assert.deepEqual(sent, ["rho"]);
	});
});

const NOVA_REPO = "fox";
const OTHER_REPO = "other-repo";
const repos: Repo[] = [
	{ name: "fox", path: "work/fox" },
	{ name: "other-repo", path: "work/other-repo" },
];
const R = (
	id: number,
	o: Partial<Ticket> = {},
	approvedAt = `2026-01-0${id}T00:00:00Z`,
): Ticket => ({ ...T(id, "ready", approvedAt), ...o });
const off: RunnerState = { online: false };
const runners =
	(nova: RunnerState, rho: RunnerState) =>
	(id: RunnerId): RunnerState =>
		id === "nova" ? nova : rho;
const pick = (
	list: Ticket[],
	nova: RunnerState,
	rho: RunnerState,
	now = 0,
	order?: AgentRef[],
) => next2(list, runners(nova, rho), repos, now, order ?? refs("nova", "rho"));

describe("scheduler: NOVA and Rho", () => {
	test("both online: NOVA gets it, the Rho nothing [FOX-6 AC2]", () => {
		assert.deepEqual(pick([R(1)], on, on), { id: 1, runner: "nova" });
	});

	test("NOVA offline: a listed repo goes to the Rho [FOX-6 AC1]", () => {
		assert.deepEqual(pick([R(1, { repo: OTHER_REPO })], off, on), {
			id: 1,
			runner: "rho",
		});
	});

	test("a repo off the list is tried by the first runner that takes work, either one (FOX-59)", () => {
		const list = [R(1, { repo: "/old/elsewhere" })];
		assert.deepEqual(pick(list, off, on), { id: 1, runner: "rho" });
		assert.deepEqual(pick(list, on, on), { id: 1, runner: "nova" });
	});

	test("NOVA's self-check skipping a repo or missing claude passes it on, as for the Rho (FOX-59)", () => {
		const list = [R(1, { repo: OTHER_REPO })];
		assert.deepEqual(
			pick(list, { ...on, env: { repos: { "other-repo": "x" } } }, on),
			{ id: 1, runner: "rho" },
		);
		assert.deepEqual(pick(list, { ...on, env: { claude: "missing" } }, on), {
			id: 1,
			runner: "rho",
		});
	});

	test("a ticket running on the Rho does not hold NOVA back (#54) [FOX-6 AC5]", () => {
		const list = [R(1, { status: "running", ranOn: "rho" }), R(2)];
		assert.deepEqual(pick(list, on, on), { id: 2, runner: "nova" });
		// Nor the Rho's own next one while NOVA runs one.
		assert.deepEqual(
			pick(
				[R(3, { status: "running", ranOn: "nova" }), R(4, { ranOn: "rho" })],
				on,
				on,
			),
			{ id: 4, runner: "rho" },
		);
	});

	test("ran on the Rho: only the Rho takes it again [FOX-6 AC6]", () => {
		const back = R(1, { ranOn: "rho" });
		assert.deepEqual(pick([back], on, on), { id: 1, runner: "rho" });
		assert.equal(pick([back], on, off), undefined);
		assert.equal(pick([back], off, off), undefined);
		// It does not hold up the queue for NOVA.
		assert.deepEqual(pick([back, R(2)], on, off), { id: 2, runner: "nova" });
		// ranOn nova waits for NOVA the same way (#46).
		assert.equal(pick([R(3, { ranOn: "nova" })], off, on), undefined);
	});

	test("Rho self-check: no claude = nothing; a broken clone = only that repo [FOX-6 AC10]", () => {
		const list = [R(1, { repo: OTHER_REPO }), R(2, { repo: NOVA_REPO })];
		assert.equal(
			pick(list, off, { ...on, env: { claude: "claude: not found" } }),
			undefined,
		);
		assert.deepEqual(
			pick(list, off, {
				...on,
				env: { repos: { "other-repo": "not a git repo" } },
			}),
			{ id: 2, runner: "rho" },
		);
		assert.deepEqual(pick(list, off, { ...on, env: {} }), {
			id: 1,
			runner: "rho",
		});
	});

	test("NOVA not reported yet, or the account's quota shut: nobody, except Rho's own tickets (D1); auto-start off: the Rho (FOX-178)", () => {
		const paused = [
			{ online: true, autoStart: true, quota: { ok: false, resetsAt: 9 } },
			{ online: true },
		];
		assert.deepEqual(pick([R(1)], { online: true, autoStart: false }, on, 0), {
			id: 1,
			runner: "rho",
		});
		for (const nova of paused) {
			assert.equal(pick([R(1)], nova, on, 0), undefined);
			assert.deepEqual(pick([R(1), R(2, { ranOn: "rho" })], nova, on, 0), {
				id: 2,
				runner: "rho",
			});
		}
		// The Rho's own gate counts for the Rho.
		assert.equal(
			pick([R(1)], off, { ...on, quota: { ok: false, resetsAt: 9 } }, 0),
			undefined,
		);
		assert.equal(pick([R(1)], off, { online: true }), undefined);
	});

	test("a pending ask at the Rho is not sent to NOVA when NOVA comes online", () => {
		let nova: RunnerState = off;
		let list = [R(1)];
		const sent: [RunnerId, number][] = [];
		const s = new Scheduler({
			order: () => refs("nova", "rho"),
			tickets: () => list,
			runner: (id) => (id === "nova" ? nova : on),
			send: (to, f) => {
				sent.push([to, f.ticket]);
				return true;
			},
			repos,
			retryMs: 60_000,
			now: () => 0,
		});
		assert.equal(s.evaluate(), 1);
		nova = on;
		assert.equal(s.runnerChanged("nova"), undefined);
		// The Rho started it; the next goes to NOVA meanwhile (#54).
		list = [R(1, { status: "running", ranOn: "rho" }), R(2)];
		assert.equal(s.evaluate(), 2);
		// The Rho said something new: it may be asked again (nothing for it here).
		assert.equal(s.runnerChanged("rho"), undefined);
		assert.deepEqual(sent, [
			["rho", 1],
			["nova", 2],
		]);
	});
});

describe("scheduler: the owner's runner order (#46)", () => {
	const PN = refs("rho", "nova");
	const pickIn = (
		order: AgentRef[],
		list: Ticket[],
		nova: RunnerState,
		rho: RunnerState,
	) => pick(list, nova, rho, 0, order);

	test("Rho → NOVA: the Rho first when it takes work; offline → NOVA", () => {
		assert.deepEqual(pickIn(PN, [R(1)], on, on), { id: 1, runner: "rho" });
		assert.deepEqual(pickIn(PN, [R(1)], on, off), { id: 1, runner: "nova" });
	});

	test("the Rho cannot run it (a skipped clone, no claude) → the next runner", () => {
		const broken = [
			[
				R(1, { repo: OTHER_REPO }),
				{ ...on, env: { repos: { "other-repo": "x" } } },
			],
			[R(1), { ...on, env: { claude: "missing" } }],
		] as const;
		for (const [t, rho] of broken) {
			assert.deepEqual(pickIn(PN, [t], on, rho), { id: 1, runner: "nova" });
			assert.equal(pickIn(PN, [t], off, rho), undefined);
		}
	});

	test("the first online one paused or its quota shut → the next one, either order (FOX-178)", () => {
		const skipped: RunnerState[] = [
			{ online: true, autoStart: false },
			{ ...on, account: "x", quota: { ok: false, resetsAt: 9 } },
		];
		for (const p of skipped) {
			assert.deepEqual(pickIn(PN, [R(1)], on, p), { id: 1, runner: "nova" });
			assert.deepEqual(pickIn(refs("nova", "rho"), [R(1)], p, on), {
				id: 1,
				runner: "rho",
			});
		}
	});

	test("the first online one has not reported yet → nobody, it is about to", () => {
		const silent: RunnerState = { online: true };
		assert.equal(pickIn(PN, [R(1)], on, silent), undefined);
		assert.equal(pickIn(refs("nova", "rho"), [R(1)], silent, on), undefined);
	});

	test("ranOn=rho: only the Rho, whatever the order", () => {
		const back = R(1, { ranOn: "rho" });
		for (const order of [PN, refs("nova", "rho")]) {
			assert.deepEqual(pickIn(order, [back], on, on), { id: 1, runner: "rho" });
			assert.equal(pickIn(order, [back], on, off), undefined);
		}
	});

	test("ranOn=nova: only NOVA, whatever the order; paused or offline = nobody", () => {
		const back = R(1, { ranOn: "nova" });
		assert.deepEqual(pickIn(PN, [back], on, on), { id: 1, runner: "nova" });
		assert.equal(
			pickIn(PN, [back], { online: true, autoStart: false }, on),
			undefined,
		);
		assert.equal(pickIn(PN, [back], off, on), undefined);
	});

	test("an unanswered ask past retryMs goes to the same runner again, never to another one a new order picks", () => {
		let order = refs("nova", "rho");
		let now = 0;
		let nova: RunnerState = on;
		const sent: RunnerId[] = [];
		const s = new Scheduler({
			tickets: () => [R(1)],
			runner: (id) => (id === "nova" ? nova : on),
			order: () => order,
			send: (to) => {
				sent.push(to);
				return true;
			},
			repos,
			retryMs: 60_000,
			now: () => now,
		});
		assert.equal(s.evaluate(), 1);
		order = PN;
		now = 61_000;
		assert.equal(s.evaluate(), 1, "asked again");
		assert.equal(s.evaluate(), undefined, "once per retryMs");
		// NOVA gone for retryMs: the pin is over, the Rho may take it.
		nova = off;
		assert.equal(s.evaluate(), undefined, "a blip may still be starting it");
		now = 121_000;
		assert.equal(s.evaluate(), 1);
		assert.deepEqual(sent, ["nova", "nova", "rho"]);
	});

	/** A Scheduler over `list` with Rho → NOVA, retryMs 60s; `sent` = its asks. */
	function asking(rho: () => RunnerState) {
		const o = {
			list: [R(1)],
			now: 0,
			order: PN,
			sent: [] as [RunnerId, number][],
		};
		const s = new Scheduler({
			tickets: () => o.list,
			runner: (id) => (id === "nova" ? on : rho()),
			order: () => o.order,
			send: (to, f) => {
				o.sent.push([to, f.ticket]);
				return true;
			},
			repos,
			retryMs: 60_000,
			now: () => o.now,
		});
		return { s, o };
	}

	test("a ticket asked of the Rho stays with it: a new order re-asks the Rho; another ticket goes by the order", () => {
		const { s, o } = asking(() => on);
		assert.equal(s.evaluate(), 1);
		o.order = refs("nova", "rho");
		o.now = 61_000;
		assert.equal(s.evaluate(), 1, "the Rho asked again, NOVA not asked");
		o.list = [R(1), R(2)];
		o.now = 130_000;
		assert.equal(s.evaluate(), 1, "1 is earlier: the Rho again");
		o.list = [R(1), R(2, { priority: "high" })];
		o.now = 200_000;
		assert.equal(s.evaluate(), 2, "a higher one goes by the order: NOVA");
		assert.deepEqual(o.sent, [
			["rho", 1],
			["rho", 1],
			["rho", 1],
			["nova", 2],
		]);
	});

	test("a pinned ticket whose runner is paused goes to the next one in order (FOX-178); one that ran there would wait", () => {
		let rho: RunnerState = on;
		const { s, o } = asking(() => rho);
		assert.equal(s.evaluate(), 1);
		rho = { ...on, autoStart: false };
		o.now = 61_000;
		assert.equal(s.evaluate(), 1, "NOVA now");
		o.list = [R(1, { ranOn: "rho" }), R(2)];
		o.now = 130_000;
		assert.equal(s.evaluate(), 2, "1 ran on the Rho: it waits, 2 goes on");
		assert.deepEqual(o.sent, [
			["rho", 1],
			["nova", 1],
			["nova", 2],
		]);
	});

	test("the pin ends when its agent's gate shuts for a session waiting to resume (FOX-178)", () => {
		let rho: RunnerState = on;
		const { s, o } = asking(() => rho);
		assert.equal(s.evaluate(), 1);
		rho = {
			...on,
			account: "x",
			quota: { ok: false, resetsAt: 3_600_000, reason: "resume" },
		};
		o.now = 61_000;
		assert.equal(s.evaluate(), 1, "NOVA now");
		assert.deepEqual(o.sent, [
			["rho", 1],
			["nova", 1],
		]);
	});

	test("the pin ends when its runner can no longer run the ticket (self-check)", () => {
		let rho: RunnerState = on;
		const { s, o } = asking(() => rho);
		assert.equal(s.evaluate(), 1);
		rho = { ...on, env: { claude: "missing" } };
		assert.equal(s.runnerChanged("rho"), 1, "NOVA now");
		assert.deepEqual(o.sent, [
			["rho", 1],
			["nova", 1],
		]);
	});

	test("the pin ends when its runner has been offline for retryMs, or the ticket leaves ready", () => {
		let rho: RunnerState = on;
		const { s, o } = asking(() => rho);
		assert.equal(s.evaluate(), 1);
		rho = off;
		assert.equal(s.runnerChanged("rho"), undefined, "a blip: kept");
		rho = on;
		o.now = 30_000;
		assert.equal(s.runnerChanged("rho"), 1, "back: the Rho again");
		rho = off;
		o.now = 40_000;
		assert.equal(s.runnerChanged("rho"), undefined);
		o.now = 100_000;
		assert.equal(s.evaluate(), 1, "gone for 60s: NOVA now");
		// Blocked and back to ready: chosen afresh.
		rho = on;
		o.list = [R(1, { status: "blocked" })];
		s.evaluate();
		o.list = [R(1)];
		assert.equal(s.runnerChanged("nova"), 1);
		assert.deepEqual(o.sent, [
			["rho", 1],
			["rho", 1],
			["nova", 1],
			["rho", 1],
		]);
	});

	test("while a pinned runner is offline within retryMs nothing else starts anywhere", () => {
		let rho: RunnerState = on;
		const { s, o } = asking(() => rho);
		assert.equal(s.evaluate(), 1);
		rho = off;
		o.list = [R(1), R(2, { ranOn: "nova" })];
		assert.equal(s.runnerChanged("rho"), undefined, "2 waits for the blip");
		o.now = 60_000;
		assert.equal(s.evaluate(), 1, "gone: 1 goes to NOVA first");
		s.close();
	});

	test("NOVA's env.claude counts too", () => {
		assert.deepEqual(
			pickIn(refs("nova", "rho"), [R(1)], { ...on, env: { claude: "x" } }, on),
			{ id: 1, runner: "rho" },
		);
	});

	test("nothing new on a full runner, pinned or not (#54)", () => {
		const { s, o } = asking(() => on);
		assert.equal(s.evaluate(), 1);
		o.list = [R(1), R(2, { status: "running", ranOn: "rho" })];
		o.now = 61_000;
		// FOX-126: its pin ends with the Rho full; NOVA, with room, gets it.
		assert.equal(s.evaluate(), 1);
		assert.deepEqual(o.sent, [
			["rho", 1],
			["nova", 1],
		]);
	});

	test("a ticket that ran nowhere passes a full runner and a paused one for the next with room; not one it ran on (FOX-106, FOX-178)", () => {
		const one = { nova: 1, rho: 1, lab: 1 };
		const order = refs("nova", "rho", "lab");
		const all = (_id: RunnerId): RunnerState => on;
		const full = [R(9, { status: "running", ranOn: "nova" })];
		const go = (list: Ticket[], runner = all) =>
			next2(list, runner, repos, 0, order, one);
		assert.deepEqual(go([...full, R(1)]), { id: 1, runner: "rho" });
		const both = [...full, R(8, { status: "running", ranOn: "rho" })];
		assert.deepEqual(go([...both, R(1)]), { id: 1, runner: "lab" });
		// Paused second: gone around too.
		const paused = (id: RunnerId) =>
			id === "rho" ? { online: true, autoStart: false } : on;
		assert.deepEqual(go([...full, R(1)], paused), { id: 1, runner: "lab" });
		// Its runner full: it waits for it.
		assert.equal(go([...full, R(1, { ranOn: "nova" })]), undefined);
	});

	test("the Scheduler reads the order on each evaluate", () => {
		let order = refs("nova", "rho");
		const sent: RunnerId[] = [];
		const s = new Scheduler({
			tickets: () => [R(1)],
			runner: () => on,
			order: () => order,
			send: (to) => {
				sent.push(to);
				return false;
			},
			repos,
			now: () => 0,
		});
		s.evaluate();
		order = PN;
		s.evaluate();
		assert.deepEqual(sent, ["nova", "rho"]);
	});
});

describe("a held place (FOX-73)", () => {
	const NOW = Date.parse("2026-01-01T12:00:00Z");
	const blocked = (
		id: number,
		status: Ticket["status"],
		approvedAt?: string,
	) => ({
		...T(id, status, approvedAt),
		ranOn: "nova" as const,
		blocker: {
			at: new Date(NOW - 60_000).toISOString(),
			by: "sess",
			where: "w",
			tried: "",
			need: "n",
		},
	});
	const on: RunnerState = { online: true, autoStart: true };

	test("an answered ticket still holding its place goes before every other ready one, any priority", () => {
		const b = T(2, "ready", "2026-01-01T00:00:00Z", "high");
		const a = blocked(1, "ready", "2026-01-02T00:00:00Z");
		assert.equal(nextTicket([b, a], on, NOW), 1);
		// Held but still blocked: the others wait for its place.
		assert.equal(nextTicket([b, blocked(1, "blocked")], on, NOW), undefined);
		// Its hold over: priority and approval time again.
		assert.equal(nextTicket([b, a], on, NOW + HOLD_MS), 2);
	});

	test("the periodic re-run gives the place away once a hold ends", async () => {
		let now = NOW;
		const sent: number[] = [];
		const list = [blocked(1, "blocked"), T(2, "ready", "2026-01-01T00:00:00Z")];
		// The hold ends 30ms from now.
		const a = list[0] as ReturnType<typeof blocked>;
		a.blocker.at = new Date(NOW - HOLD_MS + 30).toISOString();
		const s = new Scheduler({
			order: () => refs("nova", "rho"),
			tickets: () => list,
			runner: (id) => (id === "nova" ? on : { online: false }),
			send: (_to, f) => {
				sent.push(f.ticket);
				return true;
			},
			limits: () => ONE,
			intervalMs: 50,
			now: () => now,
		});
		try {
			assert.equal(s.evaluate(), undefined);
			s.start();
			now += 30;
			await new Promise((r) => setTimeout(r, 200));
			assert.deepEqual(sent, [2]);
		} finally {
			s.close();
		}
	});
});

describe("a runner with tickets off (FOX-121)", () => {
	const noTickets: RunnerState = {
		...on,
		caps: { ...ALL_CAPS, tickets: false },
	};

	test("a ticket that ran nowhere passes it by, even when the other one is full", () => {
		assert.deepEqual(pick([R(1)], on, noTickets, 0, refs("rho", "nova")), {
			id: 1,
			runner: "nova",
		});
		const full = [R(1, { status: "running", ranOn: "nova" }), R(2)];
		assert.equal(pick(full, on, noTickets), undefined);
		assert.equal(pick([R(1)], off, noTickets), undefined);
	});

	test("a ticket that ran on it still waits for it, and starts there", () => {
		const back = R(1, { ranOn: "rho" });
		assert.deepEqual(pick([back], on, noTickets), { id: 1, runner: "rho" });
		assert.equal(pick([back], on, { ...noTickets, online: false }), undefined);
	});

	test("an offline one in its grace is not waited for", () => {
		const gone: RunnerState = {
			online: false,
			offSince: 0,
			caps: { ...ALL_CAPS, tickets: false },
		};
		assert.deepEqual(pick([R(1)], on, gone, 1, refs("rho", "nova")), {
			id: 1,
			runner: "nova",
		});
	});
});

describe("a runner whose tickets go off after it was asked (FOX-121)", () => {
	test("its pin ends: once the ask is over, the ticket goes to the next runner", () => {
		let rho: RunnerState = on;
		let now = 0;
		const sent: [RunnerId, number][] = [];
		const s = new Scheduler({
			order: () => refs("rho", "nova"),
			tickets: () => [R(1)],
			runner: (id) => (id === "nova" ? on : rho),
			send: (to, f) => {
				sent.push([to, f.ticket]);
				return true;
			},
			limits: () => ONE,
			retryMs: 1000,
			now: () => now,
		});
		assert.equal(s.evaluate(), 1);
		rho = { ...on, caps: { ...ALL_CAPS, tickets: false } };
		now = 1500;
		assert.equal(s.evaluate(), 1);
		assert.deepEqual(sent, [
			["rho", 1],
			["nova", 1],
		]);
	});
});

describe("quota per Claude account (FOX-107)", () => {
	const paused = {
		ok: false,
		resetsAt: 9e15,
		reason: "five_hour",
		windows: { five_hour: { utilization: 0.9, resetsAt: 9e15 } },
	};
	const pick = (states: Record<string, RunnerState>) =>
		next2(
			[T(1, "ready", "2026-01-01T00:00:00Z")],
			(id) => states[id] ?? { online: false },
			undefined,
			0,
			refs("nova", "rho"),
			ONE,
		)?.runner;

	test("a runner whose account's quota is shut is gone around to a runner of another account", () => {
		assert.equal(
			pick({
				nova: { ...on, account: "x", quota: paused },
				rho: { ...on, account: "y" },
			}),
			"rho",
		);
	});

	test("but not to one of the same account, nor when neither names one (as before)", () => {
		assert.equal(
			pick({
				nova: { ...on, account: "x", quota: paused },
				rho: { ...on, account: "x" },
			}),
			undefined,
		);
		assert.equal(pick({ nova: { ...on, quota: paused }, rho: on }), undefined);
	});

	test("auto-start off is gone around too (FOX-178)", () => {
		assert.equal(
			pick({
				nova: { online: true, autoStart: false, account: "x" },
				rho: { ...on, account: "y" },
			}),
			"rho",
		);
	});
});
