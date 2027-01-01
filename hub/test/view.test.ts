import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { roleMark, Transcript, toolSummary } from "../web/src/view.ts";

const init = {
	type: "system",
	subtype: "init",
	model: "claude-opus-5-5",
	cwd: "/w",
};
const user = (text: string) => ({
	type: "user",
	message: { role: "user", content: [{ type: "text", text }] },
});
const assistant = (...content: unknown[]) => ({
	type: "assistant",
	message: { role: "assistant", content },
});
const toolResult = (id: string, content: unknown, is_error = false) => ({
	type: "user",
	message: {
		role: "user",
		content: [{ type: "tool_result", tool_use_id: id, content, is_error }],
	},
});
const result = {
	type: "result",
	subtype: "success",
	result: "done",
	total_cost_usd: 0.0123,
	duration_ms: 4200,
	num_turns: 2,
};

function feed(t: Transcript, events: unknown[], from = 0) {
	return events.map((e, i) => t.add(from + i, e));
}

describe("Transcript", () => {
	test("items carry their line's own time; a missing or unreadable one is left out (FOX-219)", () => {
		const at = Date.parse("2026-12-04T05:27:00.000Z");
		const timestamp = new Date(at).toISOString();
		const ats = (events: unknown[]) => {
			const t = new Transcript();
			feed(t, events);
			return t.items.map((i) => [i.kind, "at" in i ? i.at : undefined]);
		};
		const call = { type: "tool_use", id: "t", name: "Bash", input: {} };
		const lines = [
			user("hi"),
			assistant({ type: "text", text: "yo" }, call),
			toolResult("t", "out"),
		];
		assert.deepEqual(
			ats([
				...lines.slice(0, 2).map((l) => ({ ...l, timestamp })),
				{ ...lines[2], timestamp: new Date(at + 60_000).toISOString() },
				{ ...result, written_at: timestamp },
			]),
			[
				["user", at],
				["assistant", at],
				["tool", at],
				["result", at],
			],
		);
		for (const time of [{}, { timestamp: "soon" }, { timestamp: 5 }])
			assert.deepEqual(
				ats([...lines, result].map((l) => ({ ...l, ...time }))),
				[
					["user", undefined],
					["assistant", undefined],
					["tool", undefined],
					["result", undefined],
				],
			);
	});

	test("a plain turn", () => {
		const t = new Transcript();
		feed(t, [
			init,
			user("hi"),
			assistant({ type: "text", text: "hello" }),
			result,
		]);
		assert.deepEqual(
			t.items.map((i) => i.kind),
			["init", "user", "assistant", "result"],
		);
		assert.deepEqual(t.items[0], {
			kind: "init",
			seq: 0,
			model: "claude-opus-5-5",
			cwd: "/w",
		});
		assert.deepEqual(t.items[1], { kind: "user", seq: 1, text: "hi" });
		assert.deepEqual(t.items[3], {
			kind: "result",
			seq: 3,
			ok: true,
			costUsd: 0.0123,
			durationMs: 4200,
			turns: 2,
		});
		assert.equal(t.busy, false);
		assert.equal(t.nextSeq, 4);
	});

	test("busy between a user message and its result", () => {
		const t = new Transcript();
		feed(t, [init, user("hi")]);
		assert.equal(t.busy, true);
		t.add(2, result);
		assert.equal(t.busy, false);
		t.add(3, user("more"));
		assert.equal(t.busy, true);
	});

	test("tool_use gets its tool_result attached, not a separate item", () => {
		const t = new Transcript();
		feed(t, [
			user("list"),
			assistant(
				{ type: "text", text: "Looking." },
				{
					type: "tool_use",
					id: "tu1",
					name: "Bash",
					input: { command: "ls -la\necho 2" },
				},
			),
			toolResult("tu1", [{ type: "text", text: "a\nb" }]),
			toolResult("missing", "orphan"),
		]);
		assert.deepEqual(
			t.items.map((i) => i.kind),
			["user", "assistant", "tool"],
		);
		assert.deepEqual(t.items[2], {
			kind: "tool",
			seq: 1,
			id: "tu1",
			name: "Bash",
			summary: "ls -la",
			result: { isError: false, preview: "a\nb" },
		});
		assert.equal(t.busy, true, "tool results do not end a turn");
	});

	test("thinking, unknown and non-init system events are skipped", () => {
		const t = new Transcript();
		feed(t, [
			{ type: "system", subtype: "hook_response" },
			assistant({ type: "thinking", thinking: "hmm" }),
			{ type: "rate_limit_event" },
			{ type: "stream_event" },
		]);
		assert.deepEqual(t.items, []);
		assert.equal(t.nextSeq, 4);
	});

	test("error result, truncated and raw lines", () => {
		const t = new Transcript();
		feed(t, [
			{ type: "truncated", originalType: "user", bytes: 300_000 },
			{ type: "raw", line: "not json" },
			{ type: "result", subtype: "error_max_turns", is_error: true },
		]);
		assert.deepEqual(t.items, [
			{
				kind: "notice",
				seq: 0,
				text: "(a user message was too big: 293 KB left out)",
			},
			{ kind: "notice", seq: 1, text: "not json" },
			{ kind: "result", seq: 2, ok: false, text: "error_max_turns" },
		]);
	});

	test("a failed result of subtype success says its message, not success (FOX-357)", () => {
		const t = new Transcript();
		const result = "Autocompact is thrashing";
		t.add(0, { type: "result", subtype: "success", is_error: true, result });
		assert.deepEqual(t.items, [
			{ kind: "result", seq: 0, ok: false, text: result },
		]);
	});

	test("user content as a plain string", () => {
		const t = new Transcript();
		t.add(0, { type: "user", message: { role: "user", content: "plain" } });
		assert.deepEqual(t.items, [{ kind: "user", seq: 0, text: "plain" }]);
	});

	test("duplicates are ignored, gaps are reported and not applied", () => {
		const t = new Transcript();
		assert.deepEqual(feed(t, [init, user("a")]), ["added", "added"]);
		assert.equal(t.add(1, user("a")), "dup");
		assert.equal(t.add(5, user("later")), "gap");
		assert.equal(t.items.length, 2);
		assert.equal(t.nextSeq, 2);
	});
});

describe("toolSummary", () => {
	const cases: [string, unknown, string][] = [
		["Bash", { command: "npm test" }, "npm test"],
		["Read", { file_path: "/a/b.ts" }, "/a/b.ts"],
		["Edit", { file_path: "/a/c.ts", old_string: "x" }, "/a/c.ts"],
		["Grep", { pattern: "foo", path: "src" }, "foo  src"],
		["Glob", { pattern: "**/*.ts" }, "**/*.ts"],
		["WebFetch", { url: "https://x.dev" }, "https://x.dev"],
		["WebSearch", { query: "hono ws" }, "hono ws"],
		["Task", { description: "find bugs", prompt: "long" }, "find bugs"],
		["TodoWrite", { todos: [1, 2, 3] }, "3 items"],
		["mcp__x__y", { q: "first string" }, "first string"],
		["Odd", {}, ""],
	];
	for (const [name, input, want] of cases)
		test(name, () => assert.equal(toolSummary(name, input), want));

	test("long values are cut", () => {
		assert.equal(toolSummary("Bash", { command: "x".repeat(300) }).length, 120);
	});
});

describe("Transcript: questions (control_request)", () => {
	const Q = {
		question: "Which color?",
		header: "Color",
		multiSelect: false,
		options: [{ label: "Red", description: "warm" }, { label: "Blue" }],
	};
	const askUse = assistant({
		type: "tool_use",
		id: "tu1",
		name: "AskUserQuestion",
		input: { questions: [Q] },
	});
	const ctl = (tool_name: string, input: unknown, tool_use_id = "tu1") => ({
		type: "control_request",
		request_id: "r1",
		request: { subtype: "can_use_tool", tool_name, input, tool_use_id },
	});

	test("AskUserQuestion becomes one ask item, pending until its tool_result", () => {
		const t = new Transcript();
		feed(t, [
			init,
			user("pick"),
			askUse,
			ctl("AskUserQuestion", { questions: [Q] }),
		]);
		assert.deepEqual(
			t.items.map((i) => i.kind),
			["init", "user", "ask"],
			"no separate tool row for the question",
		);
		const ask = t.pendingAsk();
		assert.equal(ask?.requestId, "r1");
		assert.equal(ask?.toolName, "AskUserQuestion");
		assert.deepEqual(ask?.questions, [
			{
				question: "Which color?",
				header: "Color",
				multiSelect: false,
				options: [
					{ label: "Red", description: "warm" },
					{ label: "Blue", description: undefined },
				],
			},
		]);
		t.add(4, toolResult("tu1", 'answered: {"Which color?":"Blue"}'));
		assert.equal(t.pendingAsk(), undefined);
		const done = t.items[2] as { outcome?: { ok: boolean; text: string } };
		assert.deepEqual(done.outcome, {
			ok: true,
			text: 'answered: {"Which color?":"Blue"}',
		});
	});

	test("a declined question is not pending and not ok", () => {
		const t = new Transcript();
		feed(t, [
			askUse,
			ctl("AskUserQuestion", { questions: [Q] }),
			toolResult("tu1", "denied", true),
		]);
		assert.equal(t.pendingAsk(), undefined);
		assert.equal(
			(t.items[0] as { outcome?: { ok: boolean } }).outcome?.ok,
			false,
		);
	});

	test("another tool asking permission keeps its tool row and gets a generic ask", () => {
		const t = new Transcript();
		feed(t, [
			assistant({
				type: "tool_use",
				id: "tu2",
				name: "Bash",
				input: { command: "rm -rf build" },
			}),
			ctl("Bash", { command: "rm -rf build" }, "tu2"),
		]);
		assert.deepEqual(
			t.items.map((i) => i.kind),
			["tool", "ask"],
		);
		const ask = t.pendingAsk();
		assert.equal(ask?.questions, undefined);
		assert.equal(ask?.summary, "rm -rf build");
	});

	test("malformed questions fall back to a generic ask", () => {
		const t = new Transcript();
		feed(t, [ctl("AskUserQuestion", { questions: "nope" })]);
		assert.equal(t.pendingAsk()?.questions, undefined);
	});
});

describe("roleMark", () => {
	test("managers, planners and workers are marked", () => {
		assert.equal(roleMark({ manager: true }, false), "[manager] ");
		assert.equal(roleMark({ planner: true }, false), "[planner] ");
		assert.equal(roleMark({}, true), "↳ ");
		assert.equal(roleMark({}, false), "");
	});
});

describe("Transcript: interrupt and withdraw (FOX-13)", () => {
	const U = "11111111-1111-4111-8111-111111111111";
	const lifecycle = (state: string) => ({
		type: "command_lifecycle",
		command_uuid: U,
		state,
	});
	test("the interrupt marker is no user item; the turn's result says interrupted", () => {
		const t = new Transcript();
		feed(t, [
			init,
			user("go"),
			user("[Request interrupted by user for tool use]"),
			{ type: "result", subtype: "error_during_execution", is_error: true },
			user("next"),
			result,
		]);
		assert.deepEqual(
			t.items.map((i) => i.kind),
			["init", "user", "result", "user", "result"],
		);
		assert.equal(t.items[2].kind === "result" && t.items[2].interrupted, true);
		assert.equal(
			t.items[4].kind === "result" && t.items[4].interrupted,
			undefined,
			"only that turn",
		);
		assert.equal(t.busy, false);
	});
	test("a sent uuid is read on command_lifecycle started and echoed with its user line; queued or cancelled is neither", () => {
		const t = new Transcript();
		feed(t, [init, lifecycle("queued"), lifecycle("cancelled")]);
		assert.equal(t.read.has(U), false);
		feed(t, [lifecycle("started")], 3);
		assert.equal(t.read.has(U), true);
		assert.equal(t.echoed.has(U), false);
		assert.equal(t.busy, true, "a queued message runs by itself");
		feed(t, [{ ...user("hi"), uuid: U }], 4);
		assert.equal(t.echoed.has(U), true);
		assert.deepEqual(t.items.at(-1), {
			kind: "user",
			seq: 4,
			text: "hi",
			uuid: U,
		});
	});
	test("a marker in the tool_result's line counts; one that is not exact, or a turn that died after it, does not", () => {
		const t = new Transcript();
		feed(t, [
			init,
			user("go"),
			{
				type: "user",
				message: {
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "x",
							content: "no",
							is_error: true,
						},
						{
							type: "text",
							text: "[Request interrupted by user for tool use]",
						},
					],
				},
			},
			{ type: "result", subtype: "error_during_execution", is_error: true },
			user("[Request interrupted by user] pasted log"),
			result,
			user("[Request interrupted by user]"),
			user("resumed"),
			result,
		]);
		const rs = t.items.filter((i) => i.kind === "result");
		assert.deepEqual(
			rs.map((r) => r.kind === "result" && r.interrupted === true),
			[true, false, false],
		);
		assert.ok(
			t.items.some((i) => i.kind === "user" && i.text.endsWith("pasted log")),
		);
	});
});

describe("images in the transcript (FOX-15)", () => {
	const png = { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" };
	test("a user line's images, also with no text; odd ones are 已省略", () => {
		const t = new Transcript();
		t.add(0, {
			type: "user",
			message: {
				role: "user",
				content: [
					{ type: "image", source: png },
					{ type: "image", omitted: true, media_type: "image/png" },
					{ type: "image", source: { ...png, media_type: "image/svg+xml" } },
					{ type: "image", source: { ...png, data: '"><x' } },
				],
			},
		});
		const u = t.items[0];
		assert.equal(u.kind, "user");
		assert.deepEqual(u.kind === "user" && u.images, [
			{ mediaType: "image/png", data: png.data },
			{ omitted: true },
			{ omitted: true },
			{ omitted: true },
		]);
	});
	test("a tool result's image goes on the tool item", () => {
		const t = new Transcript();
		t.add(
			0,
			assistant({
				type: "tool_use",
				id: "r",
				name: "Read",
				input: { file_path: "/a.png" },
			}),
		);
		t.add(1, toolResult("r", [{ type: "image", source: png }]));
		const tool = t.items[0];
		assert.deepEqual(tool.kind === "tool" && tool.result, {
			isError: false,
			preview: "",
			images: [{ mediaType: "image/png", data: png.data }],
		});
	});
});

describe("system events (FOX-12)", () => {
	const sys = (t: Transcript) =>
		t.items.flatMap((i) => (i.kind === "system" ? [[i.event, i.text]] : []));

	test("a compact boundary is one line with how and the tokens before; its synthetic summary is no user item", () => {
		const t = new Transcript();
		feed(t, [
			init,
			{
				type: "system",
				subtype: "compact_boundary",
				compact_metadata: { trigger: "auto", pre_tokens: 368706 },
			},
			{ ...user("This session is being continued…"), isSynthetic: true },
			{
				type: "system",
				subtype: "compact_boundary",
				compact_metadata: { trigger: "manual" },
			},
			user("hi"),
		]);
		assert.deepEqual(sys(t), [
			["compact", "Auto compact · 368,706 tokens before"],
			["compact", "Manual compact"],
		]);
		// Only the line right after a boundary is taken for its summary.
		assert.deepEqual(
			t.items.filter((i) => i.kind === "user").map((i) => i.text),
			["hi"],
		);
	});

	test("a stop hook shows only errors or a stop, never its commands", () => {
		const hook = (extra: object) => ({
			type: "system",
			subtype: "stop_hook_summary",
			hook_infos: [{ command: "/srv/hooks/stop.sh" }],
			hook_errors: [],
			prevented_continuation: false,
			...extra,
		});
		const t = new Transcript();
		feed(t, [
			hook({}),
			hook({ hook_errors: ["a failed", "b failed"] }),
			hook({ prevented_continuation: true, stop_reason: "lint" }),
		]);
		assert.deepEqual(sys(t), [
			["hook_error", "Stop hook error: a failed\nb failed"],
			["hook_error", "Stop hook prevented continuing: lint"],
		]);
	});

	test("an api_retry says the attempt, the max and the error", () => {
		const t = new Transcript();
		feed(t, [
			{
				type: "system",
				subtype: "api_retry",
				attempt: 2,
				max_retries: 10,
				error: "Overloaded",
			},
			{
				type: "system",
				subtype: "api_retry",
				attempt: 3,
				max_retries: 10,
				error: { message: "boom" },
			},
		]);
		assert.deepEqual(sys(t), [
			["api_retry", "API retry 2/10: Overloaded"],
			["api_retry", "API retry 3/10: boom"],
		]);
	});

	test("a task notification is its summary as a system line and starts a turn", () => {
		const t = new Transcript();
		feed(t, [
			init,
			{
				type: "user",
				isReplay: true,
				origin: { kind: "task-notification" },
				message: {
					role: "user",
					content:
						"<task-notification>\n<summary>cat &gt;&gt; a &amp; b</summary>\n</task-notification>",
				},
			},
		]);
		assert.deepEqual(sys(t), [
			["task_done", "Background task done: cat >> a & b"],
		]);
		assert.equal(t.busy, true);
		assert.equal(t.items.filter((i) => i.kind === "user").length, 0);
	});

	test("a scheduler fire is a wake-up line; its echo is no user item", () => {
		const t = new Transcript();
		feed(t, [
			{
				type: "command_lifecycle",
				command_uuid: "c1",
				state: "started",
				wakeup_source: "loop_wakeup",
			},
			{ ...user("/loop x"), isReplay: true, wakeup_source: "loop_wakeup" },
			{ type: "command_lifecycle", command_uuid: "c2", state: "started" },
		]);
		assert.deepEqual(sys(t), [
			["wakeup", "Wake-up scheduled by the AI (ScheduleWakeup)"],
		]);
		assert.equal(t.items.filter((i) => i.kind === "user").length, 0);
		assert.equal(t.busy, true);
	});

	test("status lines between a compact boundary and its summary do not let it through", () => {
		const t = new Transcript();
		feed(t, [
			{ type: "system", subtype: "compact_boundary", compact_metadata: {} },
			{ type: "rate_limit_event", rate_limit_info: {} },
			{ type: "system", subtype: "thinking_tokens", tokens: 1 },
			{ ...user("summary"), isSynthetic: true },
		]);
		assert.equal(t.items.filter((i) => i.kind === "user").length, 0);
	});

	test("a compact boundary with no summary next swallows nothing later", () => {
		const t = new Transcript();
		feed(t, [
			{ type: "system", subtype: "compact_boundary", compact_metadata: {} },
			assistant({ type: "text", text: "go on" }),
			{ ...user("synthetic but not a summary"), isSynthetic: true },
		]);
		assert.deepEqual(
			t.items.filter((i) => i.kind === "user").map((i) => i.text),
			["synthetic but not a summary"],
		);
	});

	test("a task notification taken in mid-turn keeps the interrupt marker", () => {
		const t = new Transcript();
		feed(t, [
			user("go"),
			user("[Request interrupted by user]"),
			{
				type: "user",
				isReplay: true,
				origin: { kind: "task-notification" },
				message: {
					role: "user",
					content: "<task-notification>\n</task-notification>",
				},
			},
			{ ...result, subtype: "error_during_execution", is_error: true },
		]);
		const last = t.items.at(-1);
		assert.equal(last?.kind === "result" && last.interrupted, true);
	});

	test("other system subtypes show nothing", () => {
		const t = new Transcript();
		feed(t, [
			{ type: "system", subtype: "thinking_tokens", tokens: 5 },
			{ type: "system", subtype: "task_progress" },
			{ type: "system", subtype: "some_future_event", text: "x" },
		]);
		assert.deepEqual(t.items, []);
	});
});

describe("Transcript opened at its newest part (FOX-240)", () => {
	const ask = (id: string) => ({
		type: "control_request",
		request_id: `req-${id}`,
		request: {
			subtype: "can_use_tool",
			tool_name: "Bash",
			tool_use_id: id,
			input: { command: "ls" },
		},
	});
	const call = (id: string, name = "Bash", input: unknown = {}) =>
		assistant({ type: "tool_use", id, name, input });
	const numbered = (events: unknown[]) =>
		events.map((event, seq) => ({ seq, event }));

	/** `log` opened with only the lines from `cut` on. */
	function opened(
		log: unknown[],
		cut: number,
		open = { busy: false, asks: [] as number[] },
	) {
		const all = numbered(log);
		const t = new Transcript();
		t.open({
			sessionId: "s",
			events: all.slice(cut),
			nextSeq: all.length,
			more: cut > 0,
			open: { busy: open.busy, asks: open.asks.map((n) => all[n]) },
		});
		return {
			t,
			load: (from: number, to: number) => t.prepend(all.slice(from, to)),
		};
	}

	test("loaded back to its start it equals one read from the start, wherever it was cut", () => {
		const edit = { file_path: "/w/a.ts", old_string: "a", new_string: "b" };
		const log = [
			init,
			user("one"),
			call("t1"),
			call("t2", "Edit", edit),
			call("t3"),
			ask("t3"),
			toolResult("t1", "out"),
			toolResult("t2", "no such text", true),
			toolResult("t3", "allowed"),
			assistant({ type: "text", text: "done" }),
			result,
			user("two"),
		];
		const whole = new Transcript();
		feed(whole, log);
		for (let cut = 1; cut < log.length; cut++)
			for (let mid = 1; mid <= cut; mid++) {
				const { t, load } = opened(log, cut);
				assert.equal(t.first, cut);
				if (mid < cut) load(mid, cut);
				load(0, mid);
				assert.deepEqual(t.items, whole.items, `cut at ${mid} and ${cut}`);
				assert.equal(t.first, 0);
				assert.equal(t.nextSeq, log.length);
			}
	});

	test("a turn begun before the loaded part runs; older turns' ends do not end it", () => {
		const log = [user("a"), result, user("b"), assistant()];
		const { t, load } = opened(log, 3, { busy: true, asks: [] });
		assert.equal(t.busy, true);
		load(0, 3);
		assert.equal(t.busy, true);
		t.add(4, result);
		assert.equal(t.busy, false);
	});

	test("a question older than the loaded part is there once, first, then in its place, and takes its answer", () => {
		const log = [user("a"), call("t1"), ask("t1"), user("b"), user("c")];
		const { t, load } = opened(log, 4, { busy: true, asks: [2] });
		const card = t.pendingAsk();
		assert.ok(card);
		assert.deepEqual(
			t.items.map((i) => i.seq),
			[2, 4],
		);
		assert.equal(load(3, 4), 2, "the question and the new item");
		assert.deepEqual(
			t.items.map((i) => i.seq),
			[2, 3, 4],
		);
		assert.equal(load(0, 3), 3);
		assert.deepEqual(
			t.items.map((i) => i.seq),
			[0, 1, 2, 3, 4],
		);
		assert.equal(t.items[2], card, "the same item, so its card stays");
		t.add(5, toolResult("t1", "ok"));
		assert.equal(card.outcome?.ok, true);
		assert.equal(t.pendingAsk(), undefined);
	});

	test("an old question nobody answered is not what claude waits on now", () => {
		const { t, load } = opened([call("t1"), ask("t1"), user("b")], 2);
		load(0, 2);
		assert.equal(t.items.length, 3);
		assert.equal(t.pendingAsk(), undefined);
	});
});
