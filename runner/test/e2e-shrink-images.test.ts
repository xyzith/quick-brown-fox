/** FOX-176: the copies a blocker carries, drawn by the real Chromium. */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
	decodedSize,
	IMAGE_MAX_BYTES,
	type ImageAttachment,
	imageProblem,
} from "@fox/shared";
import { shrinkImages } from "../src/shrink-images.ts";
import { noisyPng } from "./fixtures/png.mjs";

describe("shrinkImages", () => {
	let dir: string;
	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "fox-shrink-"));
	});
	after(() => rm(dir, { recursive: true, force: true }));

	test("PNG and SVG files, too big each, become WebP copies in order that fit one blocker together", async () => {
		const files = [join(dir, "a.png"), join(dir, "b.svg"), join(dir, "c.png")];
		await writeFile(files[0], noisyPng(900, 900, 256, 1));
		await writeFile(
			files[1],
			'<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 20"><circle cx="5" cy="5" r="4"/></svg>',
		);
		await writeFile(files[2], noisyPng(900, 900, 256, 2));
		const out = (await shrinkImages(files)) as ImageAttachment[];
		assert.equal(out.length, 3);
		assert.equal(imageProblem(out, "blocker"), undefined);
		assert.ok(
			out.reduce((n, i) => n + decodedSize(i.data), 0) <= IMAGE_MAX_BYTES,
		);
		for (const i of out) assert.equal(i.mediaType, "image/webp");
		assert.equal(new Set(out.map((i) => i.data)).size, 3);
	});

	test("a broken image is refused by name", async () => {
		const bad = join(dir, "bad.png");
		await writeFile(bad, noisyPng(20, 20, 0).subarray(0, 20));
		await assert.rejects(shrinkImages([bad]), /cannot shrink .*bad\.png/);
	});
});
