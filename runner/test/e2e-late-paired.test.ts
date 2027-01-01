import assert from "node:assert/strict";
import { test } from "node:test";
import { runExisting } from "./fixtures/run-existing.ts";

test("the page hears late that it is paired: the whole e2e-busy-buttons still passes the first time [FOX-392 AC9]", async () => {
	const { passed, out } = await runExisting(
		{ file: "e2e-busy-buttons.test.ts", names: [] },
		{},
		"./late-paired.ts",
	);
	assert.match(out, /late paired: the page's pair\.ok is held/);
	assert.ok(passed, out);
	assert.match(out, /^# tests 6$/m);
	assert.match(out, /^# pass 6$/m);
});
