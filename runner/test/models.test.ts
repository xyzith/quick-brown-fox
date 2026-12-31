import assert from "node:assert/strict";
import { test } from "node:test";
import { modelArgs } from "../src/models.ts";
import { ticketSessionPrompt } from "../src/ticket-prompt.ts";

test("a claude session's model and effort follow what it is for; other sessions and Grok get none (FOX-356)", () => {
	const args = (effort: string) => ["--model", "opus", "--effort", effort];
	for (const use of ["ideas", "planning", "dispatch", "art"] as const)
		assert.deepEqual(modelArgs("claude", use), args("high"), use);
	assert.deepEqual(modelArgs("claude", "ticket"), args("medium"));
	assert.deepEqual(modelArgs("claude", undefined), []);
	assert.deepEqual(modelArgs("grok", "ticket"), []);
});

test("a ticket's prompt names a model for just the steps its kind hands to subagents, none for Grok (FOX-356)", () => {
	const sentence = (kind: "feature" | "refactor" | "docs" | "art") =>
		/each step\): (.*?)\. It starts cold/.exec(
			ticketSessionPrompt(7, { kind }, "/p").skeleton,
		)?.[1];
	const run = "running the tests and reading their failures";
	const review = "every review (a conflict fix's code-review too)";
	assert.equal(
		sentence("feature"),
		`opus for writing the e2e tests in RED, the simplify step, ${review}; sonnet for ${run}`,
	);
	assert.equal(
		sentence("refactor"),
		`sonnet for ${run}; opus for the simplify step, ${review}`,
	);
	assert.equal(
		sentence("docs"),
		`opus for every cold read, ${review}; sonnet for ${run}`,
	);
	assert.equal(sentence("art"), undefined);
	const grok = ticketSessionPrompt(7, { agent: "grok" }, "/p").skeleton;
	assert.match(grok, /a view without it\)\. It starts cold/);
	assert.doesNotMatch(grok, /opus|sonnet/i);
});
