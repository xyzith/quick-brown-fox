import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import {
	parseConceptArgs,
	parseTicketArgs,
	parseWorkerArgs,
} from "../src/worker-cli.ts";

const stdin = async () => "from stdin\n";
const id = "0b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";

describe("parseWorkerArgs", () => {
	test("create takes flags and a prompt, or - for stdin", async () => {
		assert.deepEqual(
			await parseWorkerArgs(
				["create", "--base", "dev", "--cwd", "/r", "fix", "it"],
				stdin,
			),
			{ op: "create", args: { prompt: "fix it", cwd: "/r", base: "dev" } },
		);
		assert.deepEqual(await parseWorkerArgs(["create", "-"], stdin), {
			op: "create",
			args: { prompt: "from stdin\n" },
		});
		await assert.rejects(parseWorkerArgs(["create"], stdin), /missing prompt/);
		await assert.rejects(
			parseWorkerArgs(["create", "--base"], stdin),
			/--base needs a value/,
		);
	});

	test("id commands", async () => {
		assert.deepEqual(await parseWorkerArgs(["send", id, "-"], stdin), {
			op: "send",
			args: { id, text: "from stdin\n" },
		});
		assert.deepEqual(
			await parseWorkerArgs(["wait", id, "--timeout", "30"], stdin),
			{ op: "wait", args: { id, timeout: 30 } },
		);
		for (const op of ["read", "close"])
			assert.deepEqual(await parseWorkerArgs([op, id], stdin), {
				op,
				args: { id },
			});
		assert.deepEqual(await parseWorkerArgs(["list"], stdin), {
			op: "list",
			args: {},
		});
		await assert.rejects(parseWorkerArgs(["read"], stdin), /missing worker id/);
		await assert.rejects(parseWorkerArgs(["nope"], stdin), /unknown worker/);
	});
});

test("parseConceptArgs (FOX-138)", async () => {
	const stdin = async () => "# from stdin\n";
	assert.deepEqual(await parseConceptArgs(["show"], stdin), {
		op: "concept.show",
		args: {},
	});
	assert.deepEqual(
		await parseConceptArgs(["create", "--title", "T", "--text", "-"], stdin),
		{ op: "concept.create", args: { title: "T", text: "# from stdin\n" } },
	);
	assert.deepEqual(
		await parseConceptArgs(["update", "4", "--text", "new"], stdin),
		{ op: "concept.update", args: { id: 4, text: "new" } },
	);
	// FOX-215
	for (const [argv, op, args] of [
		[["list"], "concept.list", {}],
		[["show", "4"], "concept.show", { id: 4 }],
		[
			["create", "--title", "T", "--text", "x", "--goal", "a", "--goal", "b"],
			"concept.create",
			{ title: "T", text: "x", goals: ["a", "b"] },
		],
		[["goal", "add", "a b"], "concept.goal", { action: "add", text: "a b" }],
		[
			["goal", "edit", "G2", "new"],
			"concept.goal",
			{ action: "edit", goal: "G2", text: "new" },
		],
		[
			["goal", "check", "G1", "--concept", "4"],
			"concept.goal",
			{ action: "check", goal: "G1", id: 4 },
		],
		// FOX-272
		[
			["ref", "show", "R1", "--concept", "4"],
			"concept.ref",
			{ action: "show", ref: "R1", id: 4 },
		],
		[
			["ref", "add", "--title", "T", "--when", "W", "--text", "-"],
			"concept.ref",
			{ action: "add", title: "T", when: "W", text: "# from stdin\n" },
		],
		[
			["ref", "edit", "R1", "--text", "x"],
			"concept.ref",
			{ action: "edit", ref: "R1", text: "x" },
		],
		[["ref", "delete", "R1"], "concept.ref", { action: "delete", ref: "R1" }],
	] as const)
		assert.deepEqual(await parseConceptArgs([...argv], stdin), { op, args });
	for (const [argv, why] of [
		[["ref", "drop", "R1"], /unknown ref command/],
		[["ref", "show"], /which ref/],
		[["ref", "add", "--title", "T", "--when", "W"], /all needed/],
		[["ref", "edit", "R1"], /--title, --when or --text/],
		[["ref", "show", "R1", "--text", "x"], /unknown argument/],
		[["goal", "drop", "G1"], /unknown goal command/],
		[["goal", "check"], /which goal/],
		[["goal", "add"], /text is missing/],
		[["goal", "add", "two", "words"], /quote the text/],
		[["update", "4", "--goal", "x"], /unknown argument/],
		[["delete"], /unknown concept command/],
		[["create", "--title", "T"], /both needed/],
		[["update"], /--title or --text/],
		[["update", "x", "--text", "t"], /must be a number/],
		[["update", "--text"], /missing value/],
		[["show", "--text", "t"], /unknown argument/],
	] as const)
		await assert.rejects(parseConceptArgs([...argv], stdin), why);
});

describe("ticket draw (FOX-217)", () => {
	const draw = (...rest: string[]) =>
		parseTicketArgs(["draw", ...rest], async () => " a fox\n");
	test("the prompt stays as it is, images are absolute and in order", async () => {
		assert.deepEqual(
			await draw(
				...["--prompt", "-", "--image", "/r/b.png", "--image", "a.png"],
				...["--out", "round-1/1.jpg"],
			),
			{
				op: "draw",
				args: {
					prompt: " a fox\n",
					images: ["/r/b.png", resolve("a.png")],
					out: "round-1/1.jpg",
				},
			},
		);
	});
	test("a missing flag or a stray argument is refused", async () => {
		await assert.rejects(draw("--out", "a.jpg"), /missing --prompt/);
		await assert.rejects(draw("--prompt", "p"), /missing --out/);
		await assert.rejects(
			draw("--prompt", "p", "--out", "a.jpg", "--image", "1.png", "2.png"),
			/unknown argument 2\.png/,
		);
	});
	test("the prompt is the text or a file's content, never a file's name", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "fox-draw-args-"));
		t.after(() => rm(dir, { recursive: true }));
		const file = join(dir, "p.txt");
		await writeFile(file, " a fox\n第二行\n");
		const out = ["--out", "a.jpg"];
		const promptOf = async (...rest: string[]) =>
			(await draw(...rest, ...out)).args.prompt;
		assert.equal(await promptOf("--prompt-file", file), " a fox\n第二行\n");
		// A folder's name, a path that is not there and a text too long for a path.
		for (const text of [dir, `${file}.old`, "a fox ".repeat(2000)])
			assert.equal(await promptOf("--prompt", text), text);
		await assert.rejects(
			promptOf("--prompt", file),
			/takes the prompt's text.*use --prompt-file/,
		);
		await assert.rejects(
			promptOf("--prompt", "p", "--prompt-file", file),
			/one of --prompt or --prompt-file/,
		);
		await assert.rejects(
			promptOf("--prompt-file", `${file}.old`),
			/cannot read --prompt-file .*p\.txt\.old/,
		);
		await writeFile(file, "");
		await assert.rejects(promptOf("--prompt-file", file), /prompt is empty/);
	});
});
