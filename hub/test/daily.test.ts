import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DAILY_KEEP, type DailyTestFrame, type RunnerId } from "@fox/shared";
import { DailyError, DailyStore, DailyTimer } from "../src/daily.ts";

const part = { pass: 1, fail: 0, skip: 0, ok: true, failed: [], tail: "" };
const rec = (i: number) => ({
	repo: "fox",
	commit: String(i % 10).repeat(40),
	at: new Date(i * 1000).toISOString(),
	unit: part,
	e2e: part,
});

describe("DailyStore (FOX-70)", () => {
	test("settings: none until saved; a bad value throws its reason", () => {
		const s = new DailyStore(":memory:");
		assert.equal(s.settings(), undefined);
		assert.throws(
			() => s.setSettings({ runner: "PC!", time: "01:00" }),
			DailyError,
		);
		assert.throws(
			() => s.setSettings({ runner: "pc", time: "01:00" }, () => false),
			/No such runner: pc/,
		);
		assert.deepEqual(s.setSettings({ runner: "rho", time: "03:30" }), {
			runner: "rho",
			time: "03:30",
		});
		s.setSettings({ runner: "nova", time: "04:00" });
		assert.deepEqual(s.settings(), { runner: "nova", time: "04:00" });
	});

	test("records newest first, the newest DAILY_KEEP kept, last commit per repo", () => {
		const s = new DailyStore(":memory:");
		for (let i = 0; i < DAILY_KEEP + 3; i++) s.add(rec(i), "nova");
		const list = s.list();
		assert.equal(list.length, DAILY_KEEP);
		assert.equal(list[0].at, rec(DAILY_KEEP + 2).at);
		assert.equal(list.at(-1)?.at, rec(3).at);
		assert.equal(s.last("fox", "nova"), rec(DAILY_KEEP + 2).commit);
		assert.equal(s.last("fox", "rho"), undefined);
		assert.equal(s.last("other-repo", "nova"), undefined);
	});

	test("each repo keeps its own newest DAILY_KEEP (FOX-284)", () => {
		const s = new DailyStore(":memory:");
		const count = (repo: string) =>
			s.list().filter((r) => r.repo === repo).length;
		for (let i = 0; i < DAILY_KEEP; i++) s.add(rec(i), "nova");
		s.add({ ...rec(99), repo: "other-repo" }, "nova");
		assert.equal(count("fox"), DAILY_KEEP);
		s.add(rec(100), "nova");
		assert.equal(count("fox"), DAILY_KEEP);
		assert.equal(count("other-repo"), 1);
		assert.ok(!s.list().some((r) => r.at === rec(0).at), "its oldest went");
	});

	test("last: a run whose suites never got going, or another runner's, does not count", () => {
		const s = new DailyStore(":memory:");
		s.add(rec(1), "nova");
		const red = { ...part, pass: 3, fail: 2, ok: false };
		s.add({ ...rec(2), e2e: red }, "nova");
		assert.equal(s.last("fox", "nova"), rec(2).commit, "a failing run counts");
		const broken = {
			pass: 0,
			fail: 0,
			skip: 0,
			ok: false,
			failed: [],
			tail: "setup failed",
		};
		s.add({ ...rec(3), unit: broken, e2e: broken }, "nova");
		s.add(rec(4), "rho");
		assert.equal(s.last("fox", "nova"), rec(2).commit);
		assert.equal(s.last("fox", "rho"), rec(4).commit);
		// Killed at the time limit: its counts are partial, it does not count.
		s.add(
			{ ...rec(5), unit: { ...part, pass: 120, timedOut: true, ok: false } },
			"rho",
		);
		assert.equal(s.last("fox", "rho"), rec(4).commit);
	});
});

describe("DailyTimer (FOX-70)", () => {
	const world = (online: Partial<Record<RunnerId, boolean>>) => {
		let now = new Date(2026, 11, 3, 3, 0).getTime();
		const store = new DailyStore(":memory:");
		const sent: [RunnerId, DailyTestFrame][] = [];
		const timer = new DailyTimer({
			store,
			repos: [{ name: "fox", path: "/srv/fox" }],
			takesTests: (id) => online[id] === true,
			send: (id, f) => {
				sent.push([id, f]);
				return true;
			},
			now: () => now,
		});
		return {
			store,
			sent,
			timer,
			move: (ms: number) => {
				now += ms;
				timer.tick();
			},
		};
	};
	const MIN = 60_000;

	test("at the time, only the chosen runner is told, once, with the last commit", () => {
		const w = world({ nova: true, rho: true });
		w.store.setSettings({ runner: "rho", time: "03:30" });
		w.store.add(rec(1), "rho");
		w.timer.arm();
		w.move(29 * MIN);
		assert.equal(w.sent.length, 0);
		w.move(MIN);
		assert.deepEqual(w.sent, [
			["rho", { t: "daily", repo: "fox", last: rec(1).commit }],
		]);
		w.move(3 * 60 * MIN);
		assert.equal(w.sent.length, 1);
	});

	test("the runner offline at the time: nobody that day, the next day it runs", () => {
		const online: Partial<Record<RunnerId, boolean>> = { nova: true };
		const w = world(online);
		w.store.setSettings({ runner: "rho", time: "03:30" });
		w.timer.arm();
		w.move(31 * MIN);
		online.rho = true;
		w.move(60 * MIN);
		assert.equal(w.sent.length, 0);
		w.move(24 * 60 * MIN);
		assert.deepEqual(
			w.sent.map(([id]) => id),
			["rho"],
		);
	});

	test("no settings: never; a time already past at start waits for tomorrow", () => {
		const w = world({ nova: true });
		w.timer.arm();
		w.move(24 * 60 * MIN);
		assert.equal(w.sent.length, 0);
		w.store.setSettings({ runner: "nova", time: "02:00" });
		w.timer.arm();
		w.move(MIN);
		assert.equal(w.sent.length, 0);
		w.move(23 * 60 * MIN);
		assert.equal(w.sent.length, 1);
	});
});

describe("DailyTimer and the Claude cloud (FOX-278)", () => {
	const at = (nova: boolean) => {
		let now = new Date(2026, 11, 3, 3, 0).getTime();
		const store = new DailyStore(":memory:");
		const sent: [RunnerId, DailyTestFrame][] = [];
		const timer = new DailyTimer({
			store,
			repos: [
				{ name: "fox", path: "/srv/fox" },
				{ name: "other-repo", path: "/srv/other-repo" },
			],
			takesTests: (id) => id !== "nova" || nova,
			cloudRunner: (repo) => (repo === "fox" ? "rho" : undefined),
			send: (id, f) => {
				sent.push([id, f]);
				return true;
			},
			now: () => now,
		});
		store.setSettings({ runner: "nova", time: "03:30" });
		const cloud = { url: "https://cloud.example.com/code/1" };
		store.add({ ...rec(1), cloud }, "rho");
		assert.deepEqual(store.list()[0].cloud, cloud);
		timer.arm();
		now += 30 * 60_000;
		timer.tick();
		return sent;
	};
	const toRho = [
		"rho",
		{ t: "daily", repo: "fox", last: rec(1).commit, cloud: true },
	];

	test("the repo goes to the runner with its cloud task, the rest to the chosen one", () => {
		assert.deepEqual(at(true), [
			toRho,
			["nova", { t: "daily", repo: "other-repo" }],
		]);
	});

	test("the chosen runner offline: the cloud repo still goes", () => {
		assert.deepEqual(at(false), [toRho]);
	});
});

describe("DailyTimer and repos a runner does not handle (FOX-149)", () => {
	test("the runner skips it with a record saying so, once, not a failure", () => {
		let now = new Date(2026, 11, 3, 3, 0).getTime();
		const store = new DailyStore(":memory:");
		const sent: [RunnerId, DailyTestFrame][] = [];
		const timer = new DailyTimer({
			store,
			repos: [
				{ name: "fox", path: "/srv/fox" },
				{ name: "win-app", path: "/srv/win-app" },
			],
			takesTests: () => true,
			send: (id, f) => {
				sent.push([id, f]);
				return true;
			},
			repoOff: (id) => (id === "rho" ? ["win-app"] : []),
			name: (id) => (id === "rho" ? "Rho" : id),
			now: () => now,
		});
		store.setSettings({ runner: "rho", time: "03:30" });
		timer.arm();
		now += 30 * 60_000;
		timer.tick();
		assert.deepEqual(
			sent.map(([, f]) => f.repo),
			["fox"],
		);
		const skipped = store.list().filter((r) => r.repo === "win-app");
		assert.equal(skipped.length, 1);
		assert.equal(skipped[0].skipped, "Rho does not handle this repo");
		assert.equal(skipped[0].runner, "rho");
		now += 24 * 60 * 60_000;
		timer.tick();
		assert.equal(
			store.list().filter((r) => r.repo === "win-app").length,
			1,
			"the same skip is not written again",
		);
		assert.equal(store.last("win-app", "rho"), undefined);
	});
});

describe("DailyStore: Make draft (FOX-245)", () => {
	const red = { ...part, fail: 1, ok: false, failed: ["adds"] };
	const A = "11111111-1111-4111-8111-111111111111";
	const B = "22222222-2222-4222-8222-222222222222";
	const failing = () => {
		const s = new DailyStore(":memory:");
		const { id } = s.add({ ...rec(1), unit: red }, "nova");
		return { s, id, plan: () => s.list().find((r) => r.id === id)?.plan };
	};

	test("one planner at a time, until its first draft", () => {
		const { s, id, plan } = failing();
		assert.equal(plan(), undefined);
		assert.deepEqual(s.plan(id, A).plan, { session: A });
		assert.deepEqual(s.plan(id, A).plan, { session: A }, "again: a no-op");
		assert.throws(() => s.plan(id, B), /already being planned/);
		s.drafted(B, 6);
		assert.deepEqual(plan(), { session: A }, "another planner's draft");
		s.drafted(A, 7);
		s.drafted(A, 8);
		s.plannerClosed(A);
		assert.deepEqual(plan(), { session: A, ticket: 7 });
		assert.throws(() => s.plan(id, B), /already ticket FOX-7/);
	});

	test("closed without a draft: another planner may take it", () => {
		const { s, id, plan } = failing();
		s.plan(id, A);
		s.plannerClosed(A);
		assert.deepEqual(plan(), { session: A, closed: true });
		s.plan(id, B);
		assert.deepEqual(plan(), { session: B });
		s.drafted(A, 7);
		assert.deepEqual(plan(), { session: B }, "the old planner's draft");
	});

	test("a closed planner that was resumed and drafted still counts", () => {
		const { s, id, plan } = failing();
		s.plan(id, A);
		s.plannerClosed(A);
		s.drafted(A, 7);
		assert.deepEqual(plan(), { session: A, ticket: 7 });
	});

	test("refused: a bad session, an unknown record, nothing to fix", () => {
		const { s, id } = failing();
		assert.throws(() => s.plan(id, "x"), DailyError);
		assert.throws(() => s.plan(id + 1, A), /No daily test record/);
		const green = s.add(rec(2), "nova");
		assert.throws(() => s.plan(green.id, A), /no failure to plan/);
	});

	test("a plan goes with its record", () => {
		const { s, id } = failing();
		s.plan(id, A);
		for (let i = 0; i < DAILY_KEEP; i++) s.add(rec(i), "nova");
		assert.throws(() => s.plan(id, A), /No daily test record/);
		assert.ok(s.list().every((r) => !r.plan));
	});
});
