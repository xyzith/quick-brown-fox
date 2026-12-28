import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fitImages } from "../src/event-images.ts";
import { userMessage } from "../src/sessions.ts";

const image = (n: number) => ({
	type: "image",
	source: { type: "base64", media_type: "image/png", data: "A".repeat(n) },
});
const readResult = (...content: unknown[]) => ({
	type: "user",
	message: {
		role: "user",
		content: [{ type: "tool_result", tool_use_id: "t", content }],
	},
	tool_use_result: {
		type: "image",
		file: { base64: "A".repeat(5000), type: "image/png" },
	},
});

describe("images in claude's lines (FOX-15)", () => {
	test("userMessage writes [text, ...image]; no empty text block; text alone as before", () => {
		const img = { mediaType: "image/png", data: "iVBORw==" };
		const block = {
			type: "image",
			source: { type: "base64", media_type: "image/png", data: "iVBORw==" },
		};
		const content = (line: string) => JSON.parse(line).message.content;
		assert.deepEqual(content(userMessage("看", undefined, [img])), [
			{ type: "text", text: "看" },
			block,
		]);
		assert.deepEqual(content(userMessage("", undefined, [img, img])), [
			block,
			block,
		]);
		assert.equal(
			userMessage("hi", "u"),
			`${JSON.stringify({ type: "user", uuid: "u", message: { role: "user", content: [{ type: "text", text: "hi" }] } })}\n`,
		);
	});

	test("an oversized Read line drops the second copy and keeps the image that fits", () => {
		const e = fitImages(readResult(image(3000)), 1000, 10_000) as ReturnType<
			typeof readResult
		>;
		assert.equal("base64" in e.tool_use_result.file, false);
		assert.deepEqual(e.message.content[0].content, [image(3000)]);
	});

	test("images past the event cap become omitted markers, in order; the rest stays", () => {
		const e = fitImages(
			readResult(image(3000), image(3000), image(100)),
			1000,
			4000,
		) as ReturnType<typeof readResult>;
		assert.deepEqual(e.message.content[0].content, [
			image(3000),
			{ type: "image", omitted: true, media_type: "image/png" },
			image(100),
		]);
	});

	test("a line too big without its images is not fitted", () => {
		const big = {
			type: "assistant",
			message: {
				content: [{ type: "text", text: "x".repeat(2000) }, image(10)],
			},
		};
		assert.equal(fitImages(big, 1000, 10_000), undefined);
	});
});
