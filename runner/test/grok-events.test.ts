import assert from "node:assert/strict";
import { test } from "node:test";
import {
	addUsage,
	answerText,
	askInput,
	hiddenReason,
	LineMapper,
	parseAdapterArgs,
	QUOTA_RETRY_MS,
	quotaRetryAt,
} from "../src/grok/events.ts";

const NOW = Date.parse("2026-12-24T10:00:00Z");

test("a used-up quota is told from other errors, with the time it names", () => {
	assert.equal(
		quotaRetryAt("usage limit reached, resets 2026-12-24T12:30:00Z", NOW),
		Date.parse("2026-12-24T12:30:00Z"),
	);
	assert.equal(quotaRetryAt("Weekly limit reached", NOW), NOW + QUOTA_RETRY_MS);
	assert.equal(
		quotaRetryAt("usage limit reached at 2026-12-24T09:00:00Z", NOW),
		NOW + QUOTA_RETRY_MS,
		"a time already past is no reset time",
	);
	assert.equal(quotaRetryAt("connection refused", NOW), undefined);
});

test("the CLI's own words for a used-up free plan or credits, which name no reset, mean an hour", () => {
	for (const text of [
		"You’ve reached your free Grok Build usage limit for now. Get SuperGrok for much higher limits, or try again later: https://grok.com/supergrok?referrer=grok-build",
		'Internal error: {\n  "message": "API error (status 402 Payment Required): personal-team-blocked:spending-limit: You have run out of credits",\n  "http_status": 402\n}',
	])
		assert.equal(quotaRetryAt(text, NOW), NOW + QUOTA_RETRY_MS, text);
});

test("the reason of a hidden 429 is this session's last since the run began", () => {
	const line = (sid: string, ts: number, reason: string) =>
		JSON.stringify({
			ts: new Date(ts).toISOString(),
			sid,
			msg: "shell.turn.inference_retry",
			ctx: { kind: "rate_limited", reason },
		});
	const log = [
		'cut off", inference_retry s1',
		line("s1", NOW - 5000, "an old run"),
		line("s1", NOW + 1, "first"),
		line("s1", NOW + 2, "second"),
		line("s2", NOW + 3, "another session"),
	].join("\n");
	assert.equal(hiddenReason(log, "s1", NOW), "second");
	assert.equal(hiddenReason(log, "s1", NOW + 10), undefined);
});

test("a question and its answer go between Grok's and claude's shapes", () => {
	assert.deepEqual(
		askInput({
			questions: [
				{ question: "Which?", multi_select: true, options: [{ label: "A" }] },
			],
		}),
		{
			questions: [
				{
					question: "Which?",
					header: "",
					multiSelect: true,
					options: [{ label: "A", description: "" }],
				},
			],
		},
	);
	assert.equal(
		answerText({
			behavior: "allow",
			updatedInput: { answers: { "Which?": "A" } },
		}),
		"The user answered: A",
	);
	assert.equal(answerText({ behavior: "deny", message: "no" }), "no");
});

test("a run's lines: unique message ids, the ask tool, readable results, pictures", () => {
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
		"base64",
	);
	const m = new LineMapper("run", () => png);
	const block = (b: unknown, id = "msg_1") => {
		const o = m.map({ type: "x", message: { id, content: [b] } });
		const msg = o.message as { id: string; content: unknown[] };
		assert.equal(msg.id, `run-${id}`);
		return msg.content[0] as Record<string, unknown>;
	};
	const result = (id: string, content: string) =>
		block({ type: "tool_result", tool_use_id: id, content, is_error: true });
	assert.equal(
		block({ type: "tool_use", id: "t1", name: "ask_user_question" }).name,
		"AskUserQuestion",
	);
	assert.deepEqual(result("t1", "Hook denied: The user answered: A"), {
		type: "tool_result",
		tool_use_id: "t1",
		content: "The user answered: A",
		is_error: false,
	});
	assert.equal(
		result("t2", "Hook denied: no").content,
		"Hook denied: no",
		"another tool's denial stays an error",
	);
	assert.equal(result("t3", '{"output_for_prompt":"hi"}').content, "hi");
	const image = result("t4", '{"type":"ImageGen","path":"/x/1.png"}')
		.content as Record<string, unknown>[];
	assert.deepEqual(
		image.map((b) => b.type),
		["text", "image"],
	);
	assert.equal(result("t5", "{not json").content, "{not json");
});

test("each run's usage adds up per model", () => {
	const run = {
		total_cost_usd: 0.5,
		modelUsage: { g: { inputTokens: 1, outputTokens: 2 } },
	};
	const one = addUsage({ costUsd: 0, models: {} }, run);
	assert.deepEqual(addUsage(one, run), {
		costUsd: 1,
		models: { g: { inputTokens: 2, outputTokens: 4 } },
	});
	assert.deepEqual(addUsage(one, {}), one);
});

test("claude's session arguments become Grok's", () => {
	const args = parseAdapterArgs([
		...["--grok-bin", "/g", "-p", "--resume", "id1", "--append-system-prompt"],
		...["Rules", "--disallowedTools", "Bash(git push:*)", "Edit", "Write"],
		...["--add-dir", "/repo"],
	]);
	assert.deepEqual(args, {
		grok: "/g",
		session: "id1",
		rules: ["Rules"],
		disallowed: ["write", "search_replace"],
		deny: ["Bash(git push*)"],
	});
	assert.throws(() => parseAdapterArgs(["--grok-bin", "/g"]), /session id/);
});
