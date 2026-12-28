import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ActivityTracker } from "../src/activity.ts";

const init = { type: "system", subtype: "init" };
const result = { type: "result", subtype: "success" };
const block = (b: Record<string, unknown>, parent?: string) => ({
	type: "assistant",
	...(parent && { parent_tool_use_id: parent }),
	message: { content: [b] },
});
const use = (id: string, name: string, parent?: string) =>
	block({ type: "tool_use", id, name }, parent);
const done = (...ids: string[]) => ({
	type: "user",
	message: {
		content: ids.map((id) => ({ type: "tool_result", tool_use_id: id })),
	},
});
const thinkingTokens = { type: "system", subtype: "thinking_tokens" };

describe("ActivityTracker (FOX-9)", () => {
	test("init thinks, a tool runs, text replies, result ends; elapsed per stretch", () => {
		const t = new ActivityTracker();
		assert.equal(t.activity(0), undefined);
		assert.equal(t.push(init, 1000), true);
		const s = t.activity(1000)?.stretch ?? 0;
		assert.deepEqual(t.activity(1500), {
			kind: "thinking",
			stretch: s,
			elapsedMs: 500,
		});
		assert.equal(t.push(block({ type: "thinking" }), 1200), false);
		assert.equal(t.push(use("a", "Bash"), 2000), true);
		assert.deepEqual(t.activity(5000), {
			kind: "tool",
			tool: "Bash",
			tools: 1,
			stretch: s + 1,
			elapsedMs: 3000,
		});
		assert.equal(t.push(done("a"), 6000), true);
		assert.equal(t.activity(6000)?.kind, "thinking");
		assert.equal(t.push(block({ type: "text", text: "hi" }), 7000), true);
		assert.deepEqual(t.activity(7100), {
			kind: "replying",
			stretch: s + 3,
			elapsedMs: 100,
		});
		assert.equal(t.push(result, 8000), true);
		assert.equal(t.activity(9000), undefined);
	});

	test("parallel tools: the first one out, how many; the stretch goes on while some are out", () => {
		const t = new ActivityTracker();
		t.push(init, 0);
		const s = t.activity(0)?.stretch ?? 0;
		t.push(use("a", "Bash"), 10);
		t.push(use("b", "Read"), 11);
		t.push(use("c", "Grep"), 12);
		assert.deepEqual(t.activity(1010), {
			kind: "tool",
			tool: "Bash",
			tools: 3,
			stretch: s + 1,
			elapsedMs: 1000,
		});
		assert.equal(t.push(done("a"), 500), true);
		assert.deepEqual(t.activity(1010), {
			kind: "tool",
			tool: "Read",
			tools: 2,
			stretch: s + 1,
			elapsedMs: 1000,
		});
		t.push(done("b", "c"), 600);
		assert.equal(t.activity(700)?.kind, "thinking");
	});

	test("a subagent's lines and thinking_tokens never replace the Agent tool", () => {
		const t = new ActivityTracker();
		t.push(init, 0);
		t.push(use("a", "Agent"), 10);
		assert.equal(t.push(use("g", "Grep", "a"), 20), false);
		assert.equal(t.push(block({ type: "text", text: "x" }, "a"), 21), false);
		assert.equal(t.push(thinkingTokens, 22), false);
		assert.equal(t.push({ ...done("g"), parent_tool_use_id: "a" }, 23), false);
		assert.equal(t.activity(30)?.tool, "Agent");
	});

	test("thinking_tokens (maybe a background subagent's) never turns a reply into thinking", () => {
		const t = new ActivityTracker();
		t.push(init, 0);
		t.push(block({ type: "text", text: "x" }), 1);
		assert.equal(t.push(thinkingTokens, 2), false);
		assert.equal(t.activity(3)?.kind, "replying");
	});

	test("outside a turn nothing shows: text and tool_use change nothing", () => {
		const t = new ActivityTracker();
		assert.equal(t.push(block({ type: "text", text: "x" }), 0), false);
		assert.equal(t.push(use("a", "Bash"), 0), false);
		assert.equal(t.activity(1), undefined);
	});

	test("background tasks: backgrounded task_started and the list count, either end event ends one", () => {
		const t = new ActivityTracker();
		const started = (id: string, bg: boolean, sub = false) => ({
			type: "system",
			subtype: "task_started",
			task_id: id,
			is_backgrounded: bg,
			...(sub && { owned_by_subagent: true }),
		});
		assert.equal(t.push(started("fg", false), 0), false, "a foreground tool");
		assert.equal(
			t.push(started("sub", true, true), 0),
			false,
			"a subagent's own",
		);
		assert.equal(t.push(started("b1", true), 0), true);
		// A foreground Bash moved to the background shows up only in the list.
		t.push(
			{
				type: "system",
				subtype: "background_tasks_changed",
				tasks: [{ task_id: "b1" }, { task_id: "fg" }],
			},
			0,
		);
		assert.equal(t.backgroundTasks, 2);
		t.push(result, 1);
		assert.equal(t.backgroundTasks, 2, "a result does not end them");
		t.push(
			{
				type: "system",
				subtype: "task_updated",
				task_id: "b1",
				patch: { status: "completed" },
			},
			2,
		);
		assert.equal(t.backgroundTasks, 1);
		t.push({ type: "system", subtype: "task_notification", task_id: "b1" }, 3);
		assert.equal(t.backgroundTasks, 1, "ending twice counts once");
		t.push({ type: "system", subtype: "task_notification", task_id: "fg" }, 4);
		assert.equal(t.backgroundTasks, 0);
	});

	test("a subagent's own task never counts, even when a list names it", () => {
		const t = new ActivityTracker();
		t.push(
			{
				type: "system",
				subtype: "task_started",
				task_id: "s1",
				is_backgrounded: true,
				owned_by_subagent: true,
			},
			0,
		);
		t.push(
			{
				type: "system",
				subtype: "background_tasks_changed",
				tasks: [{ task_id: "s1" }, { task_id: "b1" }],
			},
			0,
		);
		assert.equal(t.backgroundTasks, 1);
		assert.equal(t.anyTasks, true);
	});

	test("a list naming a subagent's task before its task_started: it stops counting once known; the restart gate still waits for it", () => {
		const t = new ActivityTracker();
		t.push(
			{
				type: "system",
				subtype: "background_tasks_changed",
				tasks: [{ task_id: "s1" }],
			},
			0,
		);
		t.push(
			{
				type: "system",
				subtype: "task_started",
				task_id: "s1",
				owned_by_subagent: true,
			},
			0,
		);
		assert.equal(t.backgroundTasks, 0);
		assert.equal(t.anyTasks, true);
		t.push(
			{
				type: "system",
				subtype: "task_updated",
				task_id: "s1",
				patch: { status: "failed" },
			},
			0,
		);
		assert.equal(t.anyTasks, false, "any final status ends it");
	});

	test("stretch numbers are unique across trackers", () => {
		const a = new ActivityTracker();
		const b = new ActivityTracker();
		a.push(init, 0);
		b.push(init, 0);
		assert.notEqual(a.activity(0)?.stretch, b.activity(0)?.stretch);
	});

	test("a queued message taken up with no init still opens a turn", () => {
		const t = new ActivityTracker();
		t.push({ type: "command_lifecycle", state: "started" }, 0);
		t.push(block({ type: "text", text: "x" }), 5);
		assert.equal(t.activity(10)?.kind, "replying");
	});
});
