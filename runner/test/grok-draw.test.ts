/** FOX-217: one picture drawn by the (fake) Grok CLI. */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type DrawJob,
	DrawQuotaError,
	drawInstruction,
	drawnPicture,
	grokDraw,
} from "../src/grok/draw.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-grok.mjs", import.meta.url),
);
const TRICKY = 'a "red" fox\n\n{"prompt":"no"} \\ 狐狸  ';

let tmp: string;
before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-grok-draw-"));
	await writeFile(
		join(tmp, "auth.json"),
		JSON.stringify({ x: { refresh_token: "r" } }),
	);
});
after(() => rm(tmp, { recursive: true, force: true }));

const draw = (job: DrawJob, home = tmp) =>
	grokDraw(FAKE, { GROK_HOME: home }, job);

describe("grokDraw", () => {
	test("the prompt and the images reach the tool as they are", async () => {
		const image = join(tmp, "ref.png");
		await writeFile(image, "reference");
		for (const images of [[], [image]]) {
			const file = await draw({ prompt: TRICKY, images });
			assert.ok((await readFile(file)).length);
		}
		const calls = (await readFile(join(tmp, "fake-draws.jsonl"), "utf8"))
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		const ref = Buffer.from("reference").toString("base64");
		assert.deepEqual(calls, [
			{ tool: "image_gen", prompt: TRICKY, images: [] },
			{ tool: "image_edit", prompt: TRICKY, images: [ref] },
		]);
	});

	test("a picture from a changed prompt is refused", async () => {
		await assert.rejects(
			draw({ prompt: "REWORD a fox", images: [] }),
			/changed the prompt/,
		);
	});

	test("a used-up quota says when it is back", async () => {
		const at = new Date(Date.now() + 3_600_000).toISOString();
		await assert.rejects(
			draw({ prompt: `DRAWQUOTA ${at}`, images: [] }),
			(e) => e instanceof DrawQuotaError && e.retryAt === Date.parse(at),
		);
	});

	test("not signed in, or no CLI: fails with the reason", async () => {
		await assert.rejects(
			draw({ prompt: "a fox", images: [] }, join(tmp, "nobody")),
			/Not signed in/,
		);
		await assert.rejects(
			grokDraw(join(tmp, "missing"), {}, { prompt: "x", images: [] }),
			/did not start/,
		);
	});
});

describe("drawnPicture", () => {
	const job = { prompt: "a fox", images: [] };
	const use = (prompt: string) => ({
		type: "assistant",
		message: {
			content: [
				{ type: "tool_use", id: "t", name: "image_gen", input: { prompt } },
			],
		},
	});
	const result = (content: string, is_error = false) => ({
		type: "user",
		message: {
			content: [{ type: "tool_result", tool_use_id: "t", content, is_error }],
		},
	});
	const path = JSON.stringify({ type: "ImageGen", path: "/g/1.jpg" });

	test("the file the tool names", () => {
		assert.equal(
			drawnPicture([use("a fox"), result(path)], job, "f"),
			"/g/1.jpg",
		);
	});
	test("a heredoc's last newline left out is no change", () => {
		const job = { prompt: "a fox\n", images: [] };
		assert.equal(
			drawnPicture([use("a fox"), result(path)], job, "f"),
			"/g/1.jpg",
		);
	});
	test("no picture: the CLI's error, the tool's, no call, else the fallback", () => {
		const why = (...lines: Record<string, unknown>[]) => {
			try {
				return drawnPicture(lines, job, "exit 1");
			} catch (e) {
				return (e as Error).message;
			}
		};
		const failed = { type: "result", is_error: true, errors: ["usage"] };
		assert.equal(
			why(use("a fox"), result("moderated", true), failed),
			"moderated\nusage",
		);
		assert.equal(why(failed), "usage");
		assert.equal(why(use("a fox"), result("moderated", true)), "moderated");
		assert.equal(why({ type: "result" }), "Grok did not draw anything");
		assert.equal(why(), "exit 1");
	});
	test("the instruction holds the job as JSON, whatever is in the prompt", () => {
		const text = drawInstruction({ prompt: TRICKY, images: ["/r/a.png"] });
		assert.match(text, /\bimage_edit\b/);
		const last = text.split("\n").at(-1) as string;
		const { prompt, image } = JSON.parse(last);
		assert.deepEqual([prompt, image], [TRICKY, ["/r/a.png"]]);
	});
});
