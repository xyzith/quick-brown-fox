import assert from "node:assert/strict";
import { test } from "node:test";
import {
	badRef,
	discussConceptPrompt,
	MAX_CONCEPT_TEXT,
	MAX_GOAL_TEXT,
	MAX_GOALS,
	MAX_PLAN_FOCUS,
	MAX_REF_TEXT,
	NEW_REPO_LINE,
	planConceptPrompt,
	refLine,
} from "../src/concepts.ts";
import { parseCommandBody } from "../src/protocol.ts";

test("session.create {concept}: an id with the version it was read at, or {} for an idea (FOX-138)", () => {
	const p = (extra: Record<string, unknown>) =>
		parseCommandBody("session.create", { cwd: ".", prompt: "hi", ...extra });
	for (const concept of [{}, { id: 3, rev: 2 }])
		assert.deepEqual(p({ concept }), {
			ok: true,
			body: { cwd: ".", prompt: "hi", concept },
		});
	for (const concept of [
		null,
		3,
		[],
		{ id: 3 },
		{ rev: 2 },
		{ id: "3", rev: 2 },
	])
		assert.equal(p({ concept }).ok, false, JSON.stringify(concept));
	for (const other of [
		{ planner: true },
		{ manager: true },
		{ deployScript: true },
		{ worktree: {} },
		{ ticket: 4 },
	])
		assert.equal(p({ concept: {}, ...other }).ok, false, JSON.stringify(other));
});

test("the longest concept still fits a first message (FOX-138)", () => {
	const c = {
		title: "T".repeat(200),
		text: "x".repeat(MAX_CONCEPT_TEXT),
		goals: Array.from({ length: MAX_GOALS }, (_, i) => ({
			id: `G${i + 1}`,
			text: "g".repeat(MAX_GOAL_TEXT),
			done: false,
		})),
		refs: [],
	};
	for (const prompt of [
		discussConceptPrompt(c, "hello"),
		planConceptPrompt(c),
		planConceptPrompt(c, "f".repeat(MAX_PLAN_FOCUS), true),
	]) {
		assert.ok(prompt.includes(c.title) && prompt.includes(c.text));
		assert.equal(
			parseCommandBody("session.create", { cwd: ".", prompt }).ok,
			true,
		);
	}
});

test("a new repo's planner prompt adds the onboarding line, the plain one not (FOX-182)", () => {
	const c = { title: "T", text: "x", goals: [], refs: [] };
	assert.ok(planConceptPrompt(c, "", true, "M").endsWith(`\n${NEW_REPO_LINE}`));
	assert.equal(
		planConceptPrompt(c, "", true, "M"),
		`${planConceptPrompt(c, "", false, "M")}\n${NEW_REPO_LINE}`,
	);
	assert.ok(!planConceptPrompt(c, "", false, "M").includes(NEW_REPO_LINE));
});

test("prompts list the goals with their state (FOX-215)", () => {
	const c = {
		title: "T",
		text: "x",
		goals: [
			{ id: "G1", text: "one", done: true },
			{ id: "G3", text: "three", done: false },
		],
		refs: [],
	};
	for (const prompt of [discussConceptPrompt(c, "hi"), planConceptPrompt(c)])
		assert.ok(prompt.includes("Goals:\nG1 [x] one\nG3 [ ] three\n"), prompt);
	assert.ok(!planConceptPrompt({ ...c, goals: [] }).includes("Goals:"));
});

test("a planner's first message has what to do this time, if anything (FOX-235)", () => {
	const c = { title: "T", text: "x", goals: [], refs: [] };
	const plain = planConceptPrompt(c, "", false, "M");
	assert.equal(planConceptPrompt(c, " \n", false, "M"), plain);
	const asked = planConceptPrompt(c, "Add a pond\nand fish", false, "M");
	assert.ok(asked.includes("this time:\nAdd a pond\nand fish\n"), asked);
	assert.ok(!plain.includes("this time:"), plain);
});

test("session.create {planConcept}: a concept's id and rev, only with planner (FOX-215)", () => {
	const p = (extra: Record<string, unknown>) =>
		parseCommandBody("session.create", { cwd: ".", prompt: "hi", ...extra });
	assert.deepEqual(p({ planner: true, planConcept: { id: 3, rev: 2 } }), {
		ok: true,
		body: {
			cwd: ".",
			prompt: "hi",
			planner: true,
			planConcept: { id: 3, rev: 2 },
		},
	});
	assert.equal(p({ planConcept: { id: 3, rev: 2 } }).ok, false);
	for (const planConcept of [3, { id: 3 }, { rev: 2 }, { id: "3", rev: 2 }])
		assert.equal(p({ planner: true, planConcept }).ok, false);
});

test("prompts list the refs by id, title and when to read (FOX-272)", () => {
	const c = {
		title: "T",
		text: "x",
		goals: [],
		refs: [
			{ id: "R1", title: "Rules", when: "Before changing a rule", rev: 1 },
			{ id: "R3", title: "Maps", when: "When drawing", rev: 2 },
		],
	};
	for (const prompt of [discussConceptPrompt(c, "hi"), planConceptPrompt(c)])
		for (const r of c.refs)
			assert.ok(prompt.includes(`\n${refLine(r)}\n`), prompt);
});

test("a ref needs a title, when to read it and a text (FOX-272)", () => {
	const ok = { title: "T", when: "W", text: "# x" };
	assert.equal(badRef(ok), undefined);
	for (const bad of [
		{ ...ok, title: " " },
		{ ...ok, when: undefined },
		{ ...ok, when: "two\nlines" },
		{ ...ok, text: "\n" },
		{ ...ok, text: "x".repeat(MAX_REF_TEXT + 1) },
	])
		assert.equal(
			typeof badRef(bad),
			"string",
			JSON.stringify(bad).slice(0, 80),
		);
});
