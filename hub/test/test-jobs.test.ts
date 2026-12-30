import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ALL_CAPS, type RunnerCaps, type TestJobFrame } from "@fox/shared";
import { RunnerStore } from "../src/runners.ts";
import { TestJobs } from "../src/test-jobs.ts";

const C = "a".repeat(40);
const id = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function world(
	o: {
		order?: string[];
		online?: string[];
		caps?: Record<string, RunnerCaps>;
		limits?: Record<string, number>;
		repoOff?: Record<string, string[]>;
		now?: () => number;
		/** The runners with a cloud task; set = the repo is switched to it. */
		cloud?: string[];
	} = {},
) {
	const ended: string[] = [];
	const sent: [string, TestJobFrame][] = [];
	const done: string[] = [];
	const w = {
		order: o.order ?? ["nova", "lab"],
		online: new Set(o.online ?? ["nova", "lab"]),
		caps: o.caps ?? {},
		limits: o.limits ?? {},
		/** Each runner's current connection token. */
		conns: new Map<string, object>(),
	};
	const jobs = new TestJobs({
		order: () => w.order,
		takesTests: (r) => w.online.has(r),
		conn: (r) => {
			if (!w.online.has(r)) return undefined;
			if (!w.conns.has(r)) w.conns.set(r, {});
			return w.conns.get(r);
		},
		caps: () => w.caps,
		limits: () => w.limits,
		repoOff: () => o.repoOff ?? {},
		cloudRunner: (_, skip) =>
			o.cloud?.find((r) => w.online.has(r) && !skip.includes(r)),
		grantOf: (t) => (t === 1 ? { grant: 1 } : undefined),
		send: (r, f) => {
			if (!w.online.has(r)) return false;
			sent.push([r, f]);
			return true;
		},
		finished: (j) => done.push(j.id),
		ended: (j) => ended.push(j.id),
		now: o.now,
	});
	const submit = (n: number, kind = "e2e", ticket = 1) =>
		jobs.submit(ticket, "s", { job: id(n), kind, commit: C, repo: "fox" });
	return { w, jobs, sent, done, ended, submit };
}

describe("TestJobs (FOX-122)", () => {
	test("a queued job says which runners it waits for: offline, or their test slots full", () => {
		const { jobs, submit } = world({
			order: ["rho", "nova", "lab"],
			online: ["rho", "lab"],
			caps: { rho: { ...ALL_CAPS, "test-e2e": false } },
		});
		submit(1);
		assert.equal(jobs.status(1, id(1)).state, "running", "Lab takes the first");
		submit(2);
		assert.deepEqual(jobs.waitingOn(jobs.status(1, id(2))), [
			{ runner: "nova", why: "offline" },
			{ runner: "lab", why: "busy" },
		]);
		assert.deepEqual(jobs.waitingOn(jobs.status(1, id(1))), [], "not queued");
	});

	test("goes to the first runner in order with the capability and a free slot; the grant rides along", () => {
		const { jobs, sent, submit } = world({
			caps: { nova: { ...ALL_CAPS, "test-e2e": false } },
		});
		submit(1);
		assert.equal(sent[0][0], "lab");
		assert.deepEqual(sent[0][1].authorization, { grant: 1 });
		assert.equal(jobs.status(1, id(1)).state, "running");
		submit(2, "unit");
		assert.equal(sent[1][0], "nova", "unit is still on for NOVA");
		submit(3);
		assert.equal(sent.length, 2, "Lab is full (limit 1): queued");
		assert.equal(jobs.status(1, id(3)).state, "queued");
		jobs.finish("lab", { job: id(1), result: { ok: true } });
		assert.equal(sent[2][0], "lab", "the queued job goes once Lab is free");
	});

	test("limits per runner; offline runners are skipped; a come-online dispatch hands it out", () => {
		const { w, jobs, sent, submit } = world({
			online: ["lab"],
			limits: { lab: 2 },
		});
		submit(1);
		submit(2);
		submit(3);
		assert.deepEqual(
			sent.map(([r]) => r),
			["lab", "lab"],
		);
		w.online.add("nova");
		jobs.dispatch();
		assert.equal(sent[2][0], "nova");
	});

	test("finish only from the runner it went to; result recorded, error not; status is per ticket", () => {
		const { jobs, done, submit } = world();
		submit(1);
		assert.throws(
			() => jobs.finish("lab", { job: id(1), result: {} }),
			/no running/,
		);
		jobs.finish("nova", { job: id(1), result: { ok: false } });
		assert.deepEqual(done, [id(1)]);
		assert.throws(
			() => jobs.finish("nova", { job: id(1), result: {} }),
			/no running/,
		);
		submit(2);
		jobs.finish("nova", { job: id(2), error: "Refused by this runner: x" });
		assert.equal(jobs.status(1, id(2)).error, "Refused by this runner: x");
		assert.deepEqual(done, [id(1)]);
		assert.throws(() => jobs.status(2, id(1)), /no test job/);
	});

	test("test.running after a reconnect ends the earlier connection's jobs it does not name", () => {
		const { w, jobs, sent, submit } = world({
			order: ["lab"],
			online: ["lab"],
			limits: { lab: 3 },
		});
		submit(1);
		submit(2);
		w.conns.set("lab", {}); // Lab reconnected (a new process, or not)
		submit(3); // sent on the new connection
		jobs.running("lab", { jobs: [id(2)] });
		const one = jobs.status(1, id(1));
		assert.equal(one.state, "done");
		assert.match(one.error ?? "", /stopped before the job finished/);
		assert.equal(jobs.status(1, id(2)).state, "running", "still running there");
		assert.equal(
			jobs.status(1, id(3)).state,
			"running",
			"sent on this connection",
		);
		assert.equal(sent.length, 3);
	});

	test("unavailable puts the job back for the other runners; none left ends it", () => {
		const { jobs, sent, submit } = world();
		submit(1);
		assert.equal(sent[0][0], "nova");
		jobs.finish("nova", { job: id(1), unavailable: "not clonable here" });
		assert.equal(sent[1][0], "lab", "handed to the next runner");
		assert.equal(jobs.status(1, id(1)).state, "running");
		jobs.finish("lab", { job: id(1), unavailable: "restarting" });
		const j = jobs.status(1, id(1));
		assert.equal(j.state, "done");
		assert.match(j.error ?? "", /No runner can run it \(lab: restarting\)/);
		assert.equal(
			sent.length,
			2,
			"never sent back to a runner that turned it down",
		);
	});

	test("a job no runner takes ends at once; a unit job still runs", () => {
		const off = { ...ALL_CAPS, "test-e2e": false };
		const { jobs, sent, submit } = world({ caps: { nova: off, lab: off } });
		submit(1);
		const j = jobs.status(1, id(1));
		assert.equal(j.state, "done");
		assert.match(j.error ?? "", /No runner takes e2e tests/);
		submit(2, "unit");
		assert.equal(sent.length, 1);
		assert.equal(sent[0][1].job, id(2));
	});

	test("refuses a bad job: id, kind, commit, files on unit, a repeat", () => {
		const { jobs, submit } = world();
		const base = { job: id(9), kind: "e2e", commit: C, repo: "r" };
		assert.throws(() => jobs.submit(1, "s", { ...base, job: "x" }), /UUID/);
		assert.throws(
			() => jobs.submit(1, "s", { ...base, kind: "perf" }),
			/unit or e2e/,
		);
		assert.throws(() => jobs.submit(1, "s", { ...base, commit: "zz" }), /sha/);
		assert.throws(
			() => jobs.submit(1, "s", { ...base, kind: "unit", files: ["a"] }),
			/test files/,
		);
		submit(1);
		assert.throws(() => submit(1), /exists/);
	});
});

describe("RunnerStore test limits (FOX-122)", () => {
	test("default 1, kept apart from the ticket limits, 1–5 only", () => {
		const s = new RunnerStore(":memory:");
		const a = s.add("pubA", "Lab");
		assert.deepEqual(s.testLimits(), { [a.id]: 1 });
		s.setTestLimits({ [a.id]: 3 });
		assert.deepEqual(s.testLimits(), { [a.id]: 3 });
		assert.deepEqual(s.limits(), { [a.id]: 1 });
		assert.throws(() => s.setTestLimits({ [a.id]: 6 }));
	});
});

describe("TestJobs and repos a runner does not handle (FOX-149)", () => {
	test("a job is not given to a runner that does not handle its repo", () => {
		const { sent, submit } = world({ repoOff: { nova: ["fox"] } });
		submit(1, "unit");
		assert.equal(sent[0][0], "lab");
	});
});

describe("TestJobs yield (FOX-161)", () => {
	test("yieldable once queued that long with every taker offline, not while one is busy", () => {
		let now = 1000;
		const { w, jobs, submit } = world({
			order: ["nova", "lab"],
			online: ["lab"],
			caps: { lab: { ...ALL_CAPS, "test-e2e": false } },
			now: () => now,
		});
		submit(1);
		const j = jobs.status(1, id(1));
		assert.equal(j.state, "queued");
		assert.equal(jobs.yieldable(j, 500), false, "too early");
		now += 500;
		assert.equal(jobs.yieldable(j, 500), true);
		w.online.add("nova");
		w.limits.nova = 0;
		assert.equal(jobs.yieldable(j, 500), false, "NOVA online but busy");
	});

	test("the wait counts from when the last busy taker went offline, not from the queueing", () => {
		let now = 0;
		const { w, jobs, submit } = world({
			order: ["nova"],
			online: ["nova"],
			limits: { nova: 0 },
			now: () => now,
		});
		submit(1);
		const j = jobs.status(1, id(1));
		now = 10_000;
		assert.equal(jobs.yieldable(j, 500), false, "NOVA busy");
		w.online.delete("nova");
		jobs.dispatch(); // the hub's runner change
		now += 499;
		assert.equal(jobs.yieldable(j, 500), false, "just went offline");
		now += 1;
		assert.equal(jobs.yieldable(j, 500), true);
	});

	test("a running job is not yieldable; ended fires when it finishes", () => {
		const { jobs, ended, submit } = world({ now: () => 0 });
		submit(1);
		const j = jobs.status(1, id(1));
		assert.equal(j.state, "running");
		assert.equal(jobs.yieldable(j, 0), false);
		jobs.finish(j.runner as string, { job: id(1), result: { ok: true } });
		assert.deepEqual(ended, [id(1)]);
	});
});

describe("TestJobs in the Claude cloud (FOX-322)", () => {
	test("e2e goes to the runner with the cloud task even with others free, and takes no slot; unit stays on a runner", () => {
		const { jobs, sent, submit } = world({ cloud: ["lab"] });
		submit(1);
		submit(2);
		assert.deepEqual(
			sent.map(([r, f]) => [r, f.cloud]),
			[
				["lab", true],
				["lab", true],
			],
			"nova is free and first, lab's limit is 1",
		);
		submit(3, "unit");
		submit(4, "unit");
		assert.deepEqual(
			sent.slice(2).map(([r, f]) => [r, f.cloud]),
			[
				["nova", undefined],
				["lab", undefined],
			],
			"lab's one slot is still free",
		);
		const url = "https://cloud.example.com/code/1";
		jobs.finish("lab", { job: id(1), result: { ok: true }, cloud: { url } });
		assert.deepEqual(jobs.status(1, id(1)).cloud, { url });
	});

	test("no online runner has a cloud task: a runner runs it as before", () => {
		const { sent, submit } = world({ cloud: ["rho"] });
		submit(1);
		assert.equal(sent[0][0], "nova");
		assert.equal(sent[0][1].cloud, undefined);
	});

	test("unavailable: another runner with the cloud task sends it, else it ends; no runner runs it", () => {
		const { jobs, sent, submit } = world({ cloud: ["lab", "nova"] });
		submit(1);
		jobs.finish("lab", { job: id(1), unavailable: "no clone" });
		assert.deepEqual(
			sent.map(([r, f]) => [r, f.cloud]),
			[
				["lab", true],
				["nova", true],
			],
		);
		jobs.finish("nova", { job: id(1), unavailable: "no clone" });
		assert.equal(sent.length, 2);
		assert.match(jobs.status(1, id(1)).error ?? "", /no clone/);
	});
});
