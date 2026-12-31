import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { BLOCKER_IMAGE_MAX_COUNT } from "@fox/shared";
import { shrinkImages } from "../src/shrink-images.ts";

// Refusals only: they come before Chromium starts, which a unit test must not
// need. The shrinking itself: e2e-shrink-images.test.ts.
describe("shrinkImages refuses (FOX-176)", () => {
	let dir: string;
	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "fox-shrink-"));
	});
	after(() => rm(dir, { recursive: true, force: true }));

	test("a missing file and one that is no image, by name", async () => {
		await assert.rejects(
			shrinkImages([join(dir, "gone.png")]),
			/cannot read image .*gone\.png/,
		);
		await writeFile(join(dir, "notes.txt"), "hello");
		await assert.rejects(
			shrinkImages([join(dir, "notes.txt")]),
			/notes\.txt is not an image/,
		);
	});

	test("a missing cell of an animation, by name (FOX-293)", async () => {
		const cell = { file: join(dir, "cell-2.png"), ms: 80 };
		await assert.rejects(
			shrinkImages([[cell, cell]]),
			/cannot read image .*cell-2\.png/,
		);
	});

	test("a motion that is none, or lacks a piece, by name", async () => {
		const file = join(dir, "wave.json");
		await writeFile(file, "{}");
		await assert.rejects(shrinkImages([file]), /wave\.json: Bad motion: /);
		const data = {
			width: 9,
			height: 9,
			pictures: { "arm.webp": {} },
			frames: { a: [{ picture: "arm.webp" }] },
			keys: [{ frame: "a", ms: 100 }],
		};
		await writeFile(file, JSON.stringify(data));
		await assert.rejects(
			shrinkImages([file]),
			/wave\.json: cannot read image .*arm\.webp/,
		);
	});

	test("a picture, a cell or a motion's piece its session may not show (FOX-316)", async () => {
		const hidden = join(dir, "hidden.webp");
		await writeFile(hidden, "RIFF0000WEBP");
		const file = join(dir, "sly.json");
		const data = {
			width: 9,
			height: 9,
			pictures: { "hidden.webp": {} },
			frames: { a: [{ picture: "hidden.webp" }] },
			keys: [{ frame: "a", ms: 100 }],
		};
		await writeFile(file, JSON.stringify(data));
		const place = async (path: string) => {
			if (path === hidden) throw new Error("not the session's");
			return path;
		};
		for (const img of [hidden, [{ file: hidden, ms: 80 }], file])
			await assert.rejects(shrinkImages([img], place), /not the session's/);
	});

	test("more images than a blocker takes", async () => {
		await assert.rejects(
			shrinkImages(Array(BLOCKER_IMAGE_MAX_COUNT + 1).fill("/x.png")),
			new RegExp(`At most ${BLOCKER_IMAGE_MAX_COUNT} images per blocker`),
		);
	});
});
