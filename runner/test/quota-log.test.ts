import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
	backfillPoints,
	buildReport,
	isPeak,
	loadUsage,
	parseTranscript,
	QuotaLog,
	readQuotaLog,
	type Usage,
} from "../src/quota-log.ts";

const dirs: string[] = [];
const tmp = async () => {
	const d = await mkdtemp(join(tmpdir(), "fox-qlog-"));
	dirs.push(d);
	return d;
};
after(async () => {
	for (const d of dirs) await rm(d, { recursive: true, force: true });
});

const RESET = Date.parse("2026-11-26T20:00:00Z");
const win = (u: number) => ({
	five_hour: { utilization: u, resetsAt: RESET, status: "allowed" },
});

/** Shape of a real claude transcript line (trimmed). */
const line = (id: string, ts: string, u: Partial<Record<string, number>>) =>
	JSON.stringify({
		type: "assistant",
		sessionId: "s1",
		timestamp: ts,
		message: {
			id,
			model: "claude-opus-5-5",
			usage: {
				input_tokens: 0,
				cache_creation_input_tokens: 0,
				cache_read_input_tokens: 0,
				output_tokens: 0,
				...u,
			},
		},
	});

describe("quota log", () => {
	test("logs only changes, 0600", async () => {
		const d = await tmp();
		const log = new QuotaLog(d);
		await log.observe(1, "a", win(0.1));
		await log.observe(2, "b", win(0.1));
		await log.observe(3, "b", win(0.2));
		const pts = await readQuotaLog(log.path);
		assert.deepEqual(
			pts.map((p) => [p.at, p.sessionId, p.windows.five_hour?.utilization]),
			[
				[1, "a", 0.1],
				[3, "b", 0.2],
			],
		);
		assert.equal((await stat(log.path)).mode & 0o777, 0o600);
	});

	test("transcripts: synthetic messages skipped, duplicate ids counted once", async () => {
		const d = await tmp();
		await mkdir(join(d, "p", "s1", "subagents"), { recursive: true });
		const a = line("m1", "2026-11-26T16:00:00Z", { output_tokens: 10 });
		await writeFile(join(d, "p", "s1.jsonl"), `${a}\n${a}\n`);
		await writeFile(
			join(d, "p", "s1", "subagents", "x.jsonl"),
			`${line("m2", "2026-11-26T16:01:00Z", { cache_creation_input_tokens: 5 })}\n${JSON.stringify(
				{
					type: "assistant",
					timestamp: "2026-11-26T16:02:00Z",
					message: { id: "m3", model: "<synthetic>", usage: {} },
				},
			)}\n`,
		);
		const u = await loadUsage([d]);
		assert.deepEqual(
			u.map((x) => [x.id, x.output, x.cacheWrite]),
			[
				["m1", 10, 0],
				["m2", 0, 5],
			],
		);
		assert.equal(parseTranscript("not json\n").length, 0);
	});

	test("backfill: a rate_limit_event takes its assistant message's time", async () => {
		const d = await tmp();
		await mkdir(join(d, "sid"));
		await writeFile(
			join(d, "sid", "out.jsonl"),
			[
				{ type: "rate_limit_event", rate_limit_info: {} },
				{ type: "assistant", message: { id: "m1" } },
				{
					type: "rate_limit_event",
					rate_limit_info: {
						status: "allowed",
						unifiedWindows: {
							five_hour: {
								utilization: 0.3,
								resetsAt: RESET / 1000,
								status: "allowed",
							},
						},
					},
				},
			]
				.map((o) => JSON.stringify(o))
				.join("\n"),
		);
		const usage = [{ id: "m1", at: 42 } as Usage];
		assert.deepEqual(await backfillPoints(d, usage), [
			{
				at: 42,
				sessionId: "sid",
				windows: { five_hour: { utilization: 0.3, resetsAt: RESET } },
			},
		]);
	});

	test("peak = weekdays 05–11 Pacific", () => {
		assert.equal(isPeak(Date.parse("2026-11-26T17:00:00Z")), true); // Thu 09:00 PST
		assert.equal(isPeak(Date.parse("2026-11-26T12:00:00Z")), false); // Thu 04:00 PST
		assert.equal(isPeak(Date.parse("2026-11-22T17:00:00Z")), false); // Sunday
	});

	test("report: tokens from window start per point reached, split by peak", () => {
		const u = (at: string, output: number): Usage => ({
			at: Date.parse(at),
			id: at,
			sessionId: "s",
			input: 0,
			cacheWrite: 0,
			cacheRead: 0,
			output,
		});
		const usage = [
			u("2026-11-26T14:00:00Z", 1000), // before the window: not counted
			u("2026-11-26T15:30:00Z", 2000), // 07:30 PST
			u("2026-11-26T17:10:00Z", 4000), // 09:10 PST
		];
		const pts = [
			{
				at: Date.parse("2026-11-26T15:40:00Z"),
				sessionId: "s",
				windows: win(0.1),
			},
			{
				at: Date.parse("2026-11-26T17:20:00Z"),
				sessionId: "s",
				windows: win(0.5),
			},
		];
		const [r] = buildReport(pts, usage);
		assert.ok(r);
		assert.equal(r.calls, 2);
		assert.equal(r.output, 6000);
		assert.equal(r.weighted, 30000);
		assert.equal(r.peakUtilization, 0.5);
		assert.equal(r.perPct, 600);
		// Both points fall in weekday 05–11 PST (13:00–19:00Z), so all of it is peak.
		assert.equal(r.perPctPeak, 600);
		assert.equal(r.perPctOffPeak, undefined);
		assert.deepEqual(
			r.segments.map((s) => [Math.round(s.pct), s.weighted]),
			[
				[10, 10000],
				[40, 20000],
			],
		);
	});
});
