import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
	DEFAULT_THRESHOLDS,
	parseRateLimit,
	QuotaStore,
	quotaGate,
} from "../src/quota.ts";

/** Shape copied from a real out.jsonl line. */
const real = {
	type: "rate_limit_event",
	rate_limit_info: {
		status: "allowed",
		resetsAt: 1795698000,
		rateLimitType: "five_hour",
		overageStatus: "rejected",
		overageDisabledReason: "org_level_disabled",
		isUsingOverage: false,
		unifiedWindows: {
			five_hour: { utilization: 0.15, resetsAt: 1795698000, status: "allowed" },
			seven_day: { utilization: 0.12, resetsAt: 1796191200, status: "allowed" },
		},
	},
	uuid: "u",
	session_id: "s",
};
const T0 = 1795690000_000;
const dirs: string[] = [];
after(async () => {
	for (const d of dirs) await rm(d, { recursive: true, force: true });
});

describe("rate limits", () => {
	test("parseRateLimit: unifiedWindows (s → ms); overageStatus is not the limit", () => {
		assert.deepEqual(parseRateLimit(real), {
			five_hour: {
				utilization: 0.15,
				resetsAt: 1795698000_000,
				status: "allowed",
			},
			seven_day: {
				utilization: 0.12,
				resetsAt: 1796191200_000,
				status: "allowed",
			},
		});
		assert.equal(parseRateLimit({ type: "result" }), undefined);
		assert.equal(parseRateLimit({ type: "rate_limit_event" }), undefined);
	});

	test("parseRateLimit: falls back to the top-level window; a top-level rejected wins", () => {
		assert.deepEqual(
			parseRateLimit({
				type: "rate_limit_event",
				rate_limit_info: {
					status: "allowed_warning",
					resetsAt: 1795698000,
					rateLimitType: "seven_day",
					utilization: 0.93,
				},
			}),
			{
				seven_day: {
					utilization: 0.93,
					resetsAt: 1795698000_000,
					status: "allowed_warning",
				},
			},
		);
		const w = parseRateLimit({
			...real,
			rate_limit_info: { ...real.rate_limit_info, status: "rejected" },
		});
		assert.equal(w?.five_hour.status, "rejected");
		assert.equal(w?.five_hour.utilization, 0.15);
		assert.equal(w?.seven_day.status, "allowed");
	});

	test("quotaGate: thresholds, rejected, passed resets count as 0, pending resumes", () => {
		const th = DEFAULT_THRESHOLDS;
		const at = T0 + 3600_000;
		const w = (five: number, seven: number, status = "allowed") => ({
			five_hour: { utilization: five, resetsAt: at, status },
			seven_day: {
				utilization: seven,
				resetsAt: at + 86400_000,
				status: "allowed",
			},
		});
		assert.deepEqual(quotaGate(w(0.79, 0.89), th, [], T0), { ok: true });
		assert.deepEqual(quotaGate(w(0.8, 0.1), th, [], T0), {
			ok: false,
			resetsAt: at,
			reason: "five_hour",
		});
		assert.deepEqual(quotaGate(w(0.1, 0.9), th, [], T0), {
			ok: false,
			resetsAt: at + 86400_000,
			reason: "seven_day",
		});
		assert.deepEqual(quotaGate(w(0.1, 0.1, "rejected"), th, [], T0), {
			ok: false,
			resetsAt: at,
			reason: "rejected",
			rejectedUntil: at,
		});
		// A later use block names itself; the rejection still shows (FOX-120).
		assert.deepEqual(quotaGate(w(0.1, 0.95, "rejected"), th, [], T0), {
			ok: false,
			resetsAt: at + 86400_000,
			reason: "seven_day",
			rejectedUntil: at,
		});
		// Past its reset, a window is empty again.
		assert.deepEqual(quotaGate(w(0.99, 0.1, "rejected"), th, [], at), {
			ok: true,
		});
		assert.deepEqual(
			quotaGate(w(0.8, 0.1), { five_hour: 0.95, seven_day: 0.9 }, [], T0),
			{ ok: true },
		);
		const resume = {
			sessionId: "s",
			ticket: 1,
			authorization: "a",
			at: at + 5,
		};
		assert.deepEqual(quotaGate({}, th, [resume], T0), {
			ok: false,
			resetsAt: at + 5,
			reason: "resume",
		});
		// A use block keeps its reason when a resume ends later (#54: the
		// hub lets a manual 開工 through a gate shut only for a resume).
		assert.deepEqual(quotaGate(w(0.85, 0.1), th, [resume], T0), {
			ok: false,
			resetsAt: at,
			reason: "five_hour",
		});
		assert.deepEqual(quotaGate(w(0.85, 0.1), th, [resume], at), {
			ok: false,
			resetsAt: at + 5,
			reason: "resume",
		});
	});

	test("QuotaStore persists windows and resumes (0600); takeDue takes only what is due", async () => {
		const d = join(await mkdtemp(join(tmpdir(), "fox-quota-")), "state");
		dirs.push(d);
		const q = await QuotaStore.open(d);
		await q.observe(parseRateLimit(real) ?? {});
		await q.addResume({
			sessionId: "s1",
			ticket: 1,
			authorization: "a",
			at: T0 + 10,
		});
		await q.addResume({
			sessionId: "s2",
			ticket: 2,
			authorization: "b",
			at: T0 + 20,
		});
		assert.equal((await stat(join(d, "quota.json"))).mode & 0o777, 0o600);
		const again = await QuotaStore.open(d);
		assert.equal(again.windows.five_hour.utilization, 0.15);
		assert.equal(again.resumes.length, 2);
		assert.deepEqual(
			(await again.takeDue(T0 + 15)).map((r) => r.sessionId),
			["s1"],
		);
		assert.deepEqual(
			(await QuotaStore.open(d)).resumes.map((r) => r.sessionId),
			["s2"],
		);
	});

	test("takeAllowed takes a cut-off session's resume once no window shuts the gate, be it a raised threshold or a reset; a rejected turn's resume stays (FOX-197)", async () => {
		const d = join(await mkdtemp(join(tmpdir(), "fox-quota-")), "state");
		dirs.push(d);
		let seven_day = 0.9;
		const q = await QuotaStore.open(d, () => ({ five_hour: 0.8, seven_day }));
		const at = T0 + 9000;
		await q.observe({
			five_hour: { utilization: 1, resetsAt: T0 + 1000, status: "rejected" },
			seven_day: { utilization: 0.92, resetsAt: at, status: "allowed" },
		});
		const r = { ticket: 1, authorization: "a", at };
		await q.addResume({ ...r, sessionId: "held", cutOff: true });
		await q.addResume({ ...r, sessionId: "rejected" });
		assert.deepEqual(await q.takeAllowed(T0 + 1000), []);
		seven_day = 0.97;
		assert.deepEqual(await q.takeAllowed(T0), [], "5 hours still rejected");
		assert.deepEqual(
			(await q.takeAllowed(T0 + 1000)).map((x) => x.sessionId),
			["held"],
		);
		assert.deepEqual(
			(await QuotaStore.open(d)).resumes.map((x) => x.sessionId),
			["rejected"],
		);
	});

	test("report() is the gate plus every window with a utilization; observedAt survives a reopen (#43)", async () => {
		const d = join(await mkdtemp(join(tmpdir(), "fox-quota-")), "state");
		dirs.push(d);
		const q = await QuotaStore.open(d);
		assert.equal(q.observedAt, undefined);
		assert.deepEqual(q.report(), { ok: true });
		await q.observe(
			{
				five_hour: {
					utilization: 0.85,
					resetsAt: T0 + 1000,
					status: "allowed",
				},
				seven_day: { resetsAt: T0 + 2000, status: "allowed" },
			},
			T0 - 5,
		);
		assert.deepEqual(q.report(T0), {
			ok: false,
			resetsAt: T0 + 1000,
			reason: "five_hour",
			windows: { five_hour: { utilization: 0.85, resetsAt: T0 + 1000 } },
		});
		assert.equal((await QuotaStore.open(d)).observedAt, T0 - 5);
		// FOX-197: the thresholds are asked for at each look, so a new one counts at once.
		let five_hour = 0.8;
		const live = await QuotaStore.open(d, () => ({ five_hour }));
		assert.equal(live.report(T0).ok, false);
		five_hour = 0.95;
		assert.equal(live.report(T0).ok, true);
	});

	test("observe: a window without utilization keeps the known one for the same period, not for a new one (#43)", async () => {
		const d = join(await mkdtemp(join(tmpdir(), "fox-quota-")), "state");
		dirs.push(d);
		const q = await QuotaStore.open(d);
		await q.observe({
			five_hour: { utilization: 0.66, resetsAt: T0 + 1000, status: "allowed" },
		});
		await q.observe({ five_hour: { resetsAt: T0 + 1000, status: "rejected" } });
		assert.deepEqual(q.windows.five_hour, {
			utilization: 0.66,
			resetsAt: T0 + 1000,
			status: "rejected",
		});
		await q.observe({ five_hour: { resetsAt: T0 + 9000, status: "rejected" } });
		assert.deepEqual(q.windows.five_hour, {
			resetsAt: T0 + 9000,
			status: "rejected",
		});
	});
});
