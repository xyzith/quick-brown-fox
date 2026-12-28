import assert from "node:assert/strict";
import { test } from "node:test";
import { type DailyRecord, dailyPlannable, dailyPrompt } from "../src/index.ts";

const part = {
	pass: 0,
	fail: 0,
	skip: 0,
	ok: true,
	failed: [] as string[],
	tail: "",
};
const rec: DailyRecord = {
	id: 1,
	repo: "demo-app",
	commit: "a".repeat(40),
	at: "2026-01-02T03:04:05.000Z",
	runner: "nova",
	unit: { ...part, pass: 41, fail: 1, ok: false, failed: ["adds"], tail: "U" },
	e2e: { ...part, pass: 7, tail: "E" },
};

test("the failure is fenced with a fresh mark, names before the tails (FOX-245)", () => {
	const text = dailyPrompt(rec, "Lab", "m1");
	const lines = text.split("\n");
	const body = lines.slice(
		lines.indexOf("==== daily test m1 begin ====") + 1,
		lines.indexOf("==== daily test m1 end ===="),
	);
	assert.deepEqual(body, [
		"Repo: demo-app",
		`Commit: ${rec.commit}`,
		`Time: ${rec.at}`,
		"Runner: Lab",
		"unit: 41 passed, 1 failed, 0 skipped",
		"- failed unit test: adds",
		"e2e: 7 passed, 0 failed, 0 skipped",
		"",
		"End of the unit output:",
		"U",
		"",
		"End of the e2e output:",
		"E",
	]);
	assert.match(lines[0], /demo-app's main failed\./);
	assert.notEqual(dailyPrompt(rec, "Lab"), dailyPrompt(rec, "Lab"));
});

test("a run that did not start, or was stopped, says so (FOX-245)", () => {
	const dead = { ...part, ok: false, tail: "setup failed" };
	const text = dailyPrompt({ ...rec, unit: dead, e2e: dead }, "Lab");
	assert.match(text, /main did not run\./);
	assert.match(text, /unit: 0 passed, 0 failed, 0 skipped \(did not run/);
	assert.match(text, /setup failed/);
	const late = { ...dead, pass: 3, timedOut: true as const };
	assert.match(
		dailyPrompt({ ...rec, e2e: late }, "Lab"),
		/e2e: 3 passed, 0 failed, 0 skipped \(stopped at the time limit/,
	);
});

test("Make draft is for failures and runs that did not start, not for a skip (FOX-245)", () => {
	const dead = { ...part, ok: false, tail: "setup failed" };
	const green = { ...rec, unit: { ...part, pass: 1 } };
	assert.equal(dailyPlannable(rec), true);
	assert.equal(dailyPlannable({ ...rec, unit: dead, e2e: dead }), true);
	assert.equal(dailyPlannable(green), false);
	assert.equal(dailyPlannable({ ...green, skipped: "not here" }), false);
});

test("a flaky record can be planned: its files in the fence, the experiments asked for (FOX-284)", () => {
	const flaky = [{ file: "test/a.e2e.ts", first: "saves: timed out" }];
	const green = { ...rec, unit: { ...part, pass: 1 } };
	const red = { ...rec, e2e: { ...rec.e2e, flaky } };
	const passed = { ...green, e2e: { ...rec.e2e, flaky } };
	assert.equal(dailyPlannable(passed), true);
	assert.match(dailyPrompt(passed, "Lab"), /^The daily .* main passed, but /);
	assert.match(dailyPrompt(red, "Lab"), /main failed\./);
	for (const r of [passed, red]) {
		const text = dailyPrompt(r, "Lab", "m1");
		const at = text.indexOf("test/a.e2e.ts; first failure: saves: timed out");
		assert.ok(at > 0 && at < text.indexOf("\n==== daily test m1 end ===="));
		assert.match(text, /three separate experiments/);
		assert.match(text, /I allow you to .* change files inside that clone/);
	}
	assert.doesNotMatch(dailyPrompt(rec, "Lab"), /experiments/);
});
