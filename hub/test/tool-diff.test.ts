import assert from "node:assert/strict";
import { test } from "node:test";
import {
	DIFF_MAX_LINES,
	inputDiff,
	resultDiff,
	textDiff,
} from "../web/src/tool-diff.ts";
import { Transcript } from "../web/src/view.ts";

test("inputDiff: Edit is old all removed then new all added; Write is content all added; others none", () => {
	assert.deepEqual(
		inputDiff("Edit", {
			file_path: "/a.ts",
			old_string: "a\nb",
			new_string: "c\n",
		}),
		{
			path: "/a.ts",
			hunks: [
				[
					{ kind: "del", text: "a" },
					{ kind: "del", text: "b" },
					{ kind: "add", text: "c" },
				],
			],
		},
	);
	assert.deepEqual(inputDiff("Write", { file_path: "/b", content: "x\n\ny" }), {
		path: "/b",
		hunks: [
			[
				{ kind: "add", text: "x" },
				{ kind: "add", text: "" },
				{ kind: "add", text: "y" },
			],
		],
	});
	assert.equal(inputDiff("Bash", { command: "ls" }), undefined);
	assert.equal(inputDiff("Edit", { old_string: "a" }), undefined);
});

test("resultDiff: numbers patch lines, skips 「\\ No newline」, refuses another path or a malformed hunk", () => {
	const r = {
		filePath: "/a.ts",
		structuredPatch: [
			{
				oldStart: 9,
				oldLines: 2,
				newStart: 9,
				newLines: 2,
				lines: [" k", "-o", "\\ No newline at end of file", "+n"],
			},
		],
	};
	assert.deepEqual(resultDiff("/a.ts", r), {
		path: "/a.ts",
		hunks: [
			[
				{ kind: "ctx", text: "k", old: 9, new: 9 },
				{ kind: "del", text: "o", old: 10 },
				{ kind: "add", text: "n", new: 10 },
			],
		],
		fromResult: true,
	});
	assert.equal(resultDiff("/other.ts", r), undefined);
	assert.equal(resultDiff("/a.ts", "Error: nope"), undefined);
	assert.equal(
		resultDiff("/a.ts", {
			filePath: "/a.ts",
			structuredPatch: [{ oldStart: 1, newStart: 1, lines: ["?x"] }],
		}),
		undefined,
	);
	assert.deepEqual(
		resultDiff("/c", {
			type: "create",
			filePath: "/c",
			content: "p\nq\n",
			structuredPatch: [],
		}),
		{
			path: "/c",
			hunks: [
				[
					{ kind: "add", text: "p", new: 1 },
					{ kind: "add", text: "q", new: 2 },
				],
			],
			fromResult: true,
		},
	);
});

test("a diff keeps at most DIFF_MAX_LINES lines and counts the rest", () => {
	const content = "x\n".repeat(DIFF_MAX_LINES + 7);
	const d = inputDiff("Write", { file_path: "/big", content });
	assert.equal(d?.hunks[0].length, DIFF_MAX_LINES);
	assert.equal(d?.omitted, 7);
});

test("Transcript: an Edit's diff comes from its input, then the result's patch, or is marked unapplied on error", () => {
	const t = new Transcript();
	const use = (seq: number, id: string) =>
		t.add(seq, {
			type: "assistant",
			message: {
				content: [
					{
						type: "tool_use",
						id,
						name: "Edit",
						input: { file_path: "/a", old_string: "o", new_string: "n" },
					},
				],
			},
		});
	const result = (seq: number, id: string, isError: boolean, tur: unknown) =>
		t.add(seq, {
			type: "user",
			tool_use_result: tur,
			message: {
				content: [
					{
						type: "tool_result",
						tool_use_id: id,
						content: "r",
						is_error: isError,
					},
				],
			},
		});
	use(0, "ok");
	const tool = (id: string) => {
		const it = t.items.find((i) => i.kind === "tool" && i.id === id);
		assert.ok(it?.kind === "tool");
		return it;
	};
	assert.equal(tool("ok").diff?.hunks[0].length, 2);
	result(1, "ok", false, {
		filePath: "/a",
		structuredPatch: [{ oldStart: 3, newStart: 3, lines: ["-o", "+n"] }],
	});
	assert.equal(tool("ok").diff?.hunks[0][0].old, 3);
	assert.equal(tool("ok").diff?.unapplied, undefined);
	use(2, "bad");
	result(3, "bad", true, "Error: String to replace not found");
	assert.equal(tool("bad").diff?.unapplied, true);
	assert.equal(tool("bad").diff?.hunks[0][0].old, undefined);
});

test("resultDiff marks fromResult, drops empty hunks; an empty patch is an empty diff", () => {
	const d = resultDiff("/a", {
		filePath: "/a",
		structuredPatch: [
			{ oldStart: 1, newStart: 1, lines: ["-a", "+b"] },
			{ oldStart: 9, newStart: 9, lines: ["\\ No newline at end of file"] },
		],
	});
	assert.equal(d?.fromResult, true);
	assert.equal(d?.hunks.length, 1);
	assert.deepEqual(
		resultDiff("/a", { filePath: "/a", type: "update", structuredPatch: [] }),
		{
			path: "/a",
			hunks: [],
			fromResult: true,
		},
	);
});

test("Transcript: a line answering two tools uses neither's tool_use_result (it is the line's, not a tool's)", () => {
	const t = new Transcript();
	const edit = (id: string) => ({
		type: "tool_use",
		id,
		name: "Edit",
		input: { file_path: "/a", old_string: "o", new_string: "n" },
	});
	t.add(0, {
		type: "assistant",
		message: { content: [edit("e1"), edit("e2")] },
	});
	t.add(1, {
		type: "user",
		tool_use_result: {
			filePath: "/a",
			structuredPatch: [{ oldStart: 5, newStart: 5, lines: ["-o", "+n"] }],
		},
		message: {
			content: [
				{ type: "tool_result", tool_use_id: "e1", content: "ok" },
				{ type: "tool_result", tool_use_id: "e2", content: "ok" },
			],
		},
	});
	for (const it of t.items)
		if (it.kind === "tool") {
			assert.ok(it.result);
			assert.equal(it.diff?.fromResult, undefined, it.id);
		}
});

test("CRLF text splits without stray \\r; a blank context line without its space is context", () => {
	assert.deepEqual(
		inputDiff("Write", { file_path: "/w", content: "a\r\nb\r\n" })?.hunks,
		[
			[
				{ kind: "add", text: "a" },
				{ kind: "add", text: "b" },
			],
		],
	);
	assert.deepEqual(
		resultDiff("/a", {
			filePath: "/a",
			structuredPatch: [{ oldStart: 2, newStart: 2, lines: ["", "+x"] }],
		})?.hunks,
		[
			[
				{ kind: "ctx", text: "", old: 2, new: 2 },
				{ kind: "add", text: "x", new: 3 },
			],
		],
	);
});

/** A diff as plain rows: sign, line numbers, text. */
const rows = (was: string, now: string) =>
	textDiff("x", was, now).hunks.map((h) =>
		h.map(
			(l) =>
				`${{ ctx: " ", del: "-", add: "+" }[l.kind]}${l.old ?? ""}:${l.new ?? ""} ${l.text}`,
		),
	);

test("textDiff: shared lines are context with both numbers, only changed ones are del / add", () => {
	assert.deepEqual(rows("a\nb\nc\nd\n", "a\nB\nc\nnew\nd\n"), [
		[" 1:1 a", "-2: b", "+:2 B", " 3:3 c", "+:4 new", " 4:5 d"],
	]);
	assert.deepEqual(rows("", "a\nb"), [["+:1 a", "+:2 b"]]);
	assert.deepEqual(rows("a\nb", ""), [["-1: a", "-2: b"]]);
	assert.deepEqual(rows("a\nb", "a\nb"), []);
});

test("textDiff: changes far apart are their own hunks, three lines of context each", () => {
	const was = Array.from({ length: 20 }, (_, i) => `l${i + 1}`);
	const now = was.with(1, "two").with(17, "eighteen");
	assert.deepEqual(rows(was.join("\n"), now.join("\n")), [
		[" 1:1 l1", "-2: l2", "+:2 two", " 3:3 l3", " 4:4 l4", " 5:5 l5"],
		[
			" 15:15 l15",
			" 16:16 l16",
			" 17:17 l17",
			"-18: l18",
			"+:18 eighteen",
			" 19:19 l19",
			" 20:20 l20",
		],
	]);
});

test("textDiff: texts too big to compare line by line show as all removed, all added", () => {
	const many = (p: string) =>
		Array.from({ length: 2100 }, (_, i) => `${p}${i}`).join("\n");
	const lines = textDiff("x", many("a"), many("b")).hunks.flat();
	assert.equal(lines.length, 4200);
	assert.ok(lines.slice(0, 2100).every((l) => l.kind === "del"));
	assert.ok(lines.slice(2100).every((l) => l.kind === "add"));
});
