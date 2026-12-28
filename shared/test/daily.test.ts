import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	DAILY_TAIL,
	type DailyPart,
	type DailyRecord,
	dailyFlakyCounts,
	dailyReport,
	nextDailyAt,
	noteTail,
	parseDailyResult,
	parseDailySettings,
	tapDetails,
	tapFiles,
	tapTail,
} from "../src/daily.ts";
import { parseHubToRunnerFrame, parseRunnerFrame } from "../src/frames.ts";

const at = (y: number, mo: number, d: number, h: number, mi: number) =>
	new Date(y, mo - 1, d, h, mi).getTime();

describe("daily settings (FOX-70)", () => {
	test("a runner id and HH:MM, else the reason", () => {
		assert.deepEqual(parseDailySettings({ runner: "rho", time: "03:30" }), {
			runner: "rho",
			time: "03:30",
		});
		assert.match(
			String(parseDailySettings({ runner: "Not an id", time: "03:30" })),
			/No such runner: Not an id/,
		);
		for (const time of ["3:30", "24:00", "03:60", " 03:30", undefined])
			assert.match(
				String(parseDailySettings({ runner: "nova", time })),
				/HH:MM/,
			);
		assert.equal(typeof parseDailySettings(null), "string");
	});

	test("the next time is strictly after now, in local time", () => {
		assert.equal(
			nextDailyAt("03:30", at(2026, 12, 3, 1, 0)),
			at(2026, 12, 3, 3, 30),
		);
		assert.equal(
			nextDailyAt("03:30", at(2026, 12, 3, 3, 30)),
			at(2026, 12, 4, 3, 30),
		);
		assert.equal(
			nextDailyAt("03:30", at(2026, 12, 31, 9, 0)),
			at(2027, 1, 1, 3, 30),
		);
	});
});

describe("tapDetails (FOX-70)", () => {
	test("skips summed; failed names are leaf failures, not a suite failing for its children, nor TODO", () => {
		const out = [
			"TAP version 13",
			"# Subtest: suite",
			"    not ok 1 - inner fails [AC1]",
			"      ---",
			"      failureType: 'testCodeFailure'",
			"      ...",
			"    ok 2 - inner skip # SKIP Rho 不跑",
			"not ok 1 - suite",
			"  ---",
			"  failureType: 'subtestsFailed'",
			"  ...",
			"not ok 2 - top \\# fails",
			"not ok 3 - top todo # TODO",
			"# skipped 1",
			"# pass 3",
			"# skipped 2",
		].join("\n");
		assert.deepEqual(tapDetails(out), {
			skip: 3,
			failed: ["inner fails [AC1]", "top # fails"],
		});
		assert.deepEqual(tapDetails("nothing"), { skip: 0, failed: [] });
	});
});

describe("daily.result and the daily frame (FOX-70)", () => {
	const part = { pass: 1, fail: 0, skip: 2, ok: true, failed: [], tail: "t" };
	test("a result is checked and capped", () => {
		const c = "a".repeat(40);
		assert.deepEqual(
			parseDailyResult({ repo: "fox", commit: c, unit: part, e2e: part }),
			{ repo: "fox", commit: c, unit: part, e2e: part },
		);
		const big = parseDailyResult({
			repo: "fox",
			commit: c,
			unit: {
				...part,
				tail: "x".repeat(DAILY_TAIL + 10),
				failed: Array(99).fill("n"),
			},
			e2e: part,
		});
		assert.equal(big?.unit.tail.length, DAILY_TAIL);
		assert.equal(big?.unit.failed.length, 50);
		const killed = parseDailyResult({
			repo: "fox",
			commit: c,
			unit: { ...part, timedOut: true },
			e2e: { ...part, timedOut: "yes" },
		});
		assert.equal(killed?.unit.timedOut, true);
		assert.equal("timedOut" in (killed?.e2e ?? {}), false);
		assert.equal(
			parseDailyResult({
				repo: "fox",
				commit: "nope",
				unit: part,
				e2e: part,
			}),
			undefined,
		);
		assert.equal(
			parseDailyResult({ repo: "fox", commit: c, unit: part }),
			undefined,
		);
	});

	test("where a cloud run ran is kept, only an https link of it (FOX-278)", () => {
		const cloud = (v: unknown) =>
			parseDailyResult({
				repo: "fox",
				commit: "c".repeat(40),
				unit: part,
				e2e: part,
				cloud: v,
			})?.cloud;
		const url = "https://cloud.example.com/code/1";
		assert.deepEqual(cloud({ url, token: "t" }), { url });
		assert.deepEqual(cloud({}), {});
		assert.deepEqual(cloud({ url: "javascript:alert(1)" }), {});
		assert.equal(cloud(undefined), undefined);
	});

	test("the hub's frame carries a repo and maybe the last commit; the runner's result is ticketless", () => {
		assert.deepEqual(
			parseHubToRunnerFrame(
				JSON.stringify({ t: "daily", repo: "fox", last: "b".repeat(40) }),
			),
			{
				t: "daily",
				repo: "fox",
				last: "b".repeat(40),
			},
		);
		assert.deepEqual(
			parseHubToRunnerFrame(
				JSON.stringify({ t: "daily", repo: "fox", last: "x" }),
			),
			{
				t: "daily",
				repo: "fox",
			},
		);
		assert.equal(
			parseHubToRunnerFrame(JSON.stringify({ t: "daily" })),
			undefined,
		);
		const op = {
			t: "ticket",
			rid: "r",
			session: "runner",
			op: "daily.result",
			args: {},
		};
		assert.ok(parseRunnerFrame(JSON.stringify(op)));
		assert.equal(
			parseRunnerFrame(JSON.stringify({ ...op, ticket: 3 })),
			undefined,
		);
	});
});

describe("tapTail (FOX-125)", () => {
	const fail = (n: number, name: string, err: string) =>
		`not ok ${n} - ${name}\n  ---\n  error: '${err}'\n  ...`;
	const noise = "ok 9 - fine\n".repeat(500);

	test("short output is kept whole", () => {
		const out = `${fail(1, "a", "x")}\nend`;
		assert.equal(tapTail(out, 4000), out);
	});

	test("long output: early failures with their diagnostics, then the end", () => {
		const out = `${fail(1, "first breaks", "connects=1")}\nnot ok 2 - todo one # TODO\n${noise}${fail(3, "a suite", "x").replace("error", "failureType: 'subtestsFailed'\n  error")}\n${noise}end of run`;
		const t = tapTail(out, 1000);
		assert.ok(t.length <= 1000, String(t.length));
		assert.match(
			t,
			/^# failed tests:\nnot ok 1 - first breaks\n {2}---\n {2}error: 'connects=1'\n {2}\.\.\./,
		);
		const head = t.slice(0, t.indexOf("# … (end of the output:)"));
		assert.doesNotMatch(head, /todo one|a suite/);
		assert.match(t, /end of run$/);
	});

	test("long output without failures is its end", () => {
		const out = `${noise}end`;
		assert.equal(tapTail(out, 100), out.slice(-100));
	});

	test("many big failures stay within max", () => {
		const out = Array.from({ length: 40 }, (_, i) =>
			fail(i + 1, `t${i}`, "y".repeat(2000)),
		).join("\n");
		const t = tapTail(out, 4000);
		assert.ok(t.length <= 4000, String(t.length));
		assert.match(t, /not ok 1 - t0/);
	});

	test("a note goes first without cutting the failures", () => {
		const out = `${fail(1, "first breaks", "connects=1")}\n${noise}end of run`;
		const t = noteTail("killed at the time limit.", tapTail(out, 1000), 1000);
		assert.ok(t.length <= 1000, String(t.length));
		assert.match(
			t,
			/^killed at the time limit\.\n# failed tests:\nnot ok 1 - first breaks\n {2}---\n {2}error: 'connects=1'/,
		);
		assert.match(t, /end of run$/);
		const plain = noteTail("note", "x".repeat(100), 50);
		assert.equal(plain, `note\n${"x".repeat(45)}`);
	});
});

describe("a daily record at a glance (FOX-171)", () => {
	const part = (o: Partial<DailyPart> = {}): DailyPart => ({
		pass: 2,
		fail: 0,
		skip: 0,
		ok: true,
		failed: [],
		tail: "",
		...o,
	});
	const rec = (o: Partial<DailyRecord> = {}): DailyRecord => ({
		id: 1,
		repo: "fox",
		commit: "a".repeat(40),
		at: "2026-01-01T00:00:00.000Z",
		runner: "nova",
		unit: part(),
		e2e: part(),
		...o,
	});

	test("both suites passed: passed", () => {
		assert.deepEqual(dailyReport(rec()), { state: "passed" });
	});

	test("failed tests grouped by ticket, criteria in order; untagged ones with their suite", () => {
		const r = dailyReport(
			rec({
				unit: part({ ok: false, fail: 1, failed: ["parses"], tail: "u" }),
				e2e: part({
					ok: false,
					fail: 3,
					failed: [
						"keeps order [FOX-9 AC10]",
						"lists [FOX-9 AC2] [FOX-3 AC1]",
						"shows [FOX-9 AC2]",
					],
					tail: "e",
				}),
			}),
		);
		assert.deepEqual(r, {
			state: "failed",
			tickets: [
				{ id: 3, criteria: ["AC1"] },
				{ id: 9, criteria: ["AC2", "AC10"] },
			],
			untagged: [{ suite: "unit", name: "parses" }],
			reasons: [],
		});
	});

	test("setup failed (no counts in either suite): did not run, the reason once", () => {
		const broken = part({ pass: 0, ok: false, tail: "setup failed" });
		assert.deepEqual(dailyReport(rec({ unit: broken, e2e: broken })), {
			state: "not-run",
			reasons: ["setup failed"],
		});
	});

	test("timed out with no failed test named: did not run", () => {
		const r = dailyReport(
			rec({ e2e: part({ ok: false, timedOut: true, tail: "killed" }) }),
		);
		assert.deepEqual(r, { state: "not-run", reasons: ["killed"] });
	});

	test("a skipped record (repo not handled there): did not run, with why", () => {
		assert.deepEqual(dailyReport(rec({ skipped: "Rho does not handle" })), {
			state: "not-run",
			reasons: ["Rho does not handle"],
		});
	});

	test("a suite that failed without naming a test: failed, its tail as the reason", () => {
		const r = dailyReport(rec({ e2e: part({ ok: false, tail: "exit 1" }) }));
		assert.deepEqual(r, {
			state: "failed",
			tickets: [],
			untagged: [],
			reasons: ["exit 1"],
		});
	});

	test("flaky counts: the last 14 days only, most first (FOX-284)", () => {
		const now = Date.parse("2026-02-01T00:00:00.000Z");
		const on = (at: string, ...files: string[]) =>
			rec({
				at,
				e2e: part({ flaky: files.map((file) => ({ file, first: "x" })) }),
			});
		assert.deepEqual(
			dailyFlakyCounts(
				[
					on("2026-01-31T00:00:00.000Z", "a.ts", "b.ts"),
					rec({ at: "2026-01-30T00:00:00.000Z" }),
					on("2026-01-18T00:00:00.000Z", "b.ts"),
					on("2026-01-17T23:59:59.000Z", "a.ts", "a2.ts"),
				],
				now,
			),
			[
				{ file: "b.ts", count: 2 },
				{ file: "a.ts", count: 1 },
			],
		);
	});
});

describe("flaky files and file times (FOX-284)", () => {
	test("read from the script's lines at column 0; none printed, none there", () => {
		assert.deepEqual(
			tapFiles(
				[
					"# file done test/a.ts",
					"# file time test/a.ts 4.2",
					"    # file time test/nested.ts 9",
					"# file time test/b.ts 12",
					"# file time test/c.ts soon",
					"# flaky: test/a.ts passed when run again; first: saves: timed out",
					"# flaky: test/b.ts",
					"# tests 2",
				].join("\n"),
			),
			{
				flaky: [
					{ file: "test/a.ts", first: "saves: timed out" },
					{ file: "test/b.ts", first: "" },
				],
				times: [
					{ file: "test/a.ts", seconds: 4.2 },
					{ file: "test/b.ts", seconds: 12 },
				],
			},
		);
		assert.deepEqual(tapFiles("ok 1 - a\n# tests 1"), {});
	});

	test("a result keeps them, checked and capped", () => {
		const part = { pass: 1, fail: 0, skip: 0, ok: true, failed: [], tail: "" };
		const e2eOf = (o: object) =>
			parseDailyResult({
				repo: "fox",
				commit: "a".repeat(40),
				unit: part,
				e2e: { ...part, ...o },
			})?.e2e;
		assert.deepEqual(
			e2eOf({
				flaky: [
					{ file: "a.ts", first: "x".repeat(5000) },
					{ first: "y" },
					null,
				],
				times: [
					{ file: "a.ts", seconds: 1.5, more: 1 },
					{ file: "b.ts", seconds: "2" },
					{ file: "c.ts", seconds: -1 },
				],
			}),
			{
				...part,
				flaky: [{ file: "a.ts", first: "x".repeat(1000) }],
				times: [{ file: "a.ts", seconds: 1.5 }],
			},
		);
		assert.deepEqual(e2eOf({ flaky: [], times: "no" }), part);
	});
});
