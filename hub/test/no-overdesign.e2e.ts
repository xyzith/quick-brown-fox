/**
 * FOX-123: the 「不過度設計」 rule in the planner prompt.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { plannerPrompt } from "../../runner/src/manager.ts";

test("plannerPrompt keeps rare edge cases and transition states out of the spec and questions [FOX-123 AC3]", () => {
	const prompt = plannerPrompt("/srv/repo");
	const line = prompt
		.split("\n")
		.find((l) => /rare/i.test(l) && /edge case/i.test(l));
	assert.ok(line, "planner prompt has no line about rare edge cases");
	assert.match(line, /transition/i);
	assert.match(line, /story/);
	assert.match(line, /criteria/);
	assert.match(line, /Open questions/);
	assert.match(line, /ask/i);
	assert.match(line, /data/i);
});
