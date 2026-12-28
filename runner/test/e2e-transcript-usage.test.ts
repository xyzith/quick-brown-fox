/**
 * FOX-114 end to end: the local analysis script
 * .claude/scripts/analyze/transcript-usage/transcript-usage.mjs on
 * transcripts written into a temp dir (~/.claude/projects format, and a
 * stream-json out.jsonl): characters of tool_result per kind (the tool it
 * answers; a Bash call running `ticket test` is its own kind), each
 * turn's input / cache write / cache read / output, and per-session and
 * overall turns and peak context; several files in one run are summed
 * (AC5 per its D3: the tool that makes the numbers, not the decision).
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { apiUsage, assistantLine, turnsOf } from "./fixtures/turns.ts";
import { childTestEnv, run } from "./fixtures/util.ts";

const SCRIPT = fileURLToPath(
	new URL(
		"../../.claude/scripts/analyze/transcript-usage/transcript-usage.mjs",
		import.meta.url,
	),
);

type Report = {
	files: number;
	categories: Record<string, number>;
	turns: {
		file: string;
		turn: number;
		input: number;
		cacheWrite: number;
		cacheRead: number;
		output: number;
		context: number;
	}[];
	sessions: { file: string; turns: number; peakContext: number }[];
	totals: {
		turns: number;
		peakContext: number;
		input: number;
		cacheWrite: number;
		cacheRead: number;
		output: number;
	};
};

let tmp: string;
before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-fox114-script-"));
});
after(async () => {
	if (tmp) await rm(tmp, { recursive: true, force: true });
});

const toolUse = (id: string, name: string, input: object) => ({
	type: "tool_use",
	id,
	name,
	input,
});
/** A transcript user line answering `id` with `content`. */
const result = (
	id: string,
	content: unknown,
	o: { sidechain?: boolean } = {},
) => ({
	type: "user",
	...(o.sidechain !== undefined && { isSidechain: o.sidechain }),
	message: {
		role: "user",
		content: [{ type: "tool_result", tool_use_id: id, content }],
	},
});
const user = (text: string) => ({
	type: "user",
	message: { role: "user", content: text },
});

const jsonl = (lines: object[]) =>
	`${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;

const runScript = (args: string[]) =>
	run(process.execPath, [SCRIPT, ...args], { env: childTestEnv() });

async function report(args: string[]): Promise<Report> {
	const r = await runScript(["--json", ...args]);
	assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr}`);
	return JSON.parse(r.stdout) as Report;
}

const BASH_OUT = "x".repeat(1234);
const READ_OUT = "line\n".repeat(300); // 1500
const TEST_OUT = [
	{ type: "text", text: "ok 1 - a\n".repeat(50) }, // 450
	{ type: "text", text: "# pass 50\n" }, // 10
];
const GREP_OUT = "found";

/** One session: Bash, Read, a `ticket test` Bash (array content), Grep, a sidechain's and an orphan result. */
const ONE = [
	user("start"),
	assistantLine("msg_1", apiUsage(5, 2000, 10_000, 40), {
		content: [{ type: "text", text: "looking" }],
	}),
	assistantLine("msg_1", apiUsage(5, 2000, 10_000, 40), {
		content: [toolUse("tu_bash", "Bash", { command: "ls -la" })],
	}),
	result("tu_bash", BASH_OUT),
	assistantLine("msg_2", apiUsage(3, 1500, 12_000, 60), {
		content: [toolUse("tu_read", "Read", { file_path: "/srv/a.ts" })],
	}),
	result("tu_read", READ_OUT),
	assistantLine("msg_3", apiUsage(2, 400, 13_500, 30), {
		content: [
			toolUse("tu_test", "Bash", {
				command: '"$FOX_RUNNER_BIN" ticket test e2e',
			}),
			toolUse("tu_grep", "Grep", { pattern: "x" }),
		],
	}),
	result("tu_test", TEST_OUT),
	result("tu_grep", GREP_OUT),
	// A subagent's line in the main transcript: skipped.
	assistantLine("msg_side", apiUsage(1, 900_000, 0, 1), {
		sidechain: true,
		content: [toolUse("tu_side", "Read", { file_path: "/srv/b" })],
	}),
	result("tu_side", "y".repeat(99_999), { sidechain: true }),
	// No tool_use for it.
	result("tu_lost", "zz"),
	assistantLine("msg_4", apiUsage(1, 100, 14_000, 200), {
		content: [{ type: "text", text: "done" }],
	}),
];

/** Another session, as stream-json out.jsonl lines: a subagent's (parent_tool_use_id) does not count. */
const TWO = [
	{ type: "system", subtype: "init", session_id: "s2" },
	assistantLine("msg_t1", apiUsage(9, 5000, 30_000, 70), {
		content: [toolUse("tu_b2", "Bash", { command: "npm test" })],
	}),
	result("tu_b2", "abc"),
	assistantLine("msg_sub2", apiUsage(1, 1, 999_999, 1), {
		parent: "tu_agent",
		content: [toolUse("tu_sub", "Bash", { command: "echo" })],
	}),
	{ ...result("tu_sub", "q".repeat(500)), parent_tool_use_id: "tu_agent" },
	assistantLine("msg_t2", apiUsage(4, 300, 36_000, 20), {
		content: [toolUse("tu_r2", "Read", { file_path: "/srv/c" })],
	}),
	result("tu_r2", [{ type: "text", text: "12345678" }]),
	{ type: "result", subtype: "success", session_id: "s2" },
];

/** The per-turn rows the script should print for `lines`, in order. */
function turnRows(file: string, lines: object[]) {
	const seen = new Set<string>();
	const rows: Report["turns"] = [];
	for (const l of lines as {
		type?: string;
		isSidechain?: boolean;
		parent_tool_use_id?: string;
		message?: { id?: string; usage?: ReturnType<typeof apiUsage> };
	}[]) {
		const u = l.message?.usage;
		const id = l.message?.id;
		if (l.type !== "assistant" || !u || !id) continue;
		if (l.isSidechain || l.parent_tool_use_id || seen.has(id)) continue;
		seen.add(id);
		const input = u.input_tokens;
		const cacheWrite = u.cache_creation_input_tokens;
		const cacheRead = u.cache_read_input_tokens;
		rows.push({
			file,
			turn: rows.length + 1,
			input,
			cacheWrite,
			cacheRead,
			output: u.output_tokens,
			context: input + cacheWrite + cacheRead,
		});
	}
	return rows;
}

describe("transcript usage analysis script (FOX-114)", () => {
	test("one transcript with Bash, Read, Grep, a ticket test run (array content), a sidechain's and an orphan tool_result: characters per kind, and each turn's input, cache write, cache read and output [FOX-114 AC4]", async () => {
		const file = join(tmp, "one.jsonl");
		await writeFile(file, jsonl(ONE));
		const r = await report([file]);
		assert.equal(r.files, 1);
		assert.deepEqual(r.categories, {
			Bash: 1234,
			Read: 1500,
			"ticket test": 460,
			Grep: 5,
			unknown: 2,
		});
		const rows = turnRows(file, ONE);
		assert.equal(rows.length, 4);
		assert.deepEqual(r.turns, rows);
		const want = turnsOf(ONE);
		assert.deepEqual(want, { turns: 4, peakContext: 14_101 });
		assert.deepEqual(r.sessions, [{ file, ...want }]);
		assert.deepEqual(r.totals, {
			turns: 4,
			peakContext: 14_101,
			input: 11,
			cacheWrite: 4000,
			cacheRead: 49_500,
			output: 330,
		});

		// Without --json: a report that names every kind.
		const h = await runScript([file]);
		assert.equal(h.code, 0, h.stderr);
		for (const k of ["Bash", "Read", "ticket test", "Grep", "unknown"])
			assert.ok(h.stdout.includes(k), `${k} in ${h.stdout}`);
	});

	test("several transcripts in one run (a projects transcript found by session id, and a stream-json out.jsonl): characters per kind and turns, peak context and token totals are summed over all files [FOX-114 AC5]", async () => {
		const projects = join(tmp, "projects");
		const proj = join(projects, "-srv-work-fox");
		await mkdir(proj, { recursive: true });
		const sid = "0f0e0d0c-1111-4222-8333-444455556666";
		const one = join(proj, `${sid}.jsonl`);
		await writeFile(one, jsonl(ONE));
		const two = join(tmp, "out.jsonl");
		await writeFile(two, jsonl(TWO));

		const r = await report(["--projects", projects, sid, two]);
		assert.equal(r.files, 2);
		assert.deepEqual(r.categories, {
			Bash: 1234 + 3,
			Read: 1500 + 8,
			"ticket test": 460,
			Grep: 5,
			unknown: 2,
		});
		const a = turnsOf(ONE);
		const b = turnsOf(TWO);
		assert.deepEqual(b, { turns: 2, peakContext: 36_304 });
		assert.deepEqual(r.sessions, [
			{ file: one, ...a },
			{ file: two, ...b },
		]);
		assert.deepEqual(r.turns, [...turnRows(one, ONE), ...turnRows(two, TWO)]);
		assert.deepEqual(r.totals, {
			turns: 6,
			peakContext: 36_304,
			input: 11 + 13,
			cacheWrite: 4000 + 5300,
			cacheRead: 49_500 + 66_000,
			output: 330 + 90,
		});
	});
});
