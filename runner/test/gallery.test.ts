import assert from "node:assert/strict";
import { test } from "node:test";
import { parseGallery } from "../src/gallery.ts";

const parse = (list: unknown) =>
	parseGallery(JSON.stringify(list), new Set(["ash"]));

test("a gallery's good items are kept in their order", () => {
	const items = [
		{ title: "Hill", path: "art/hill.png" },
		{ title: "Wave", path: "art/wave.json", character: "ash" },
		{ title: "Run", path: "art/run.webp", frame: { width: 64, ms: 80 } },
		{ title: "Jump", path: "art/j.webp", frame: { width: 64, ms: [80, 90] } },
	];
	assert.deepEqual(parse({ items }), { items, problems: [] });
});

test("an item with a problem is left out and named; the others stay", () => {
	const good = { title: "Hill", path: "art/hill.png" };
	for (const [bad, why] of [
		["art/a.png", /^item 1 must be an object/],
		[{ path: "a.png" }, /^item 1 needs a title/],
		[{ title: "A" }, /^item 1 \(A\) needs a path/],
		[{ ...good, charater: "ash" }, /\(Hill\) has an unknown field "charater"/],
		[{ ...good, character: "bo" }, /names the character "bo"/],
		[{ ...good, path: "a.json", frame: { width: 1, ms: 1 } }, /only for a pic/],
		[{ ...good, frame: 64 }, /needs frame.width/],
		[{ ...good, frame: { width: 0, ms: 80 } }, /needs frame.width/],
		[{ ...good, frame: { width: 64 } }, /needs frame.ms/],
		[{ ...good, frame: { width: 64, ms: [] } }, /needs frame.ms/],
		[{ ...good, frame: { width: 64, ms: [80, 0] } }, /needs frame.ms/],
		[{ ...good, frame: { width: 64, ms: 80, fps: 1 } }, /field "fps"/],
	] as const) {
		const { items, problems } = parse({ items: [bad, good] });
		assert.deepEqual(items, [good]);
		assert.equal(problems.length, 1);
		assert.match(problems[0], why);
	}
});

test("a file that is no gallery at all is one problem", () => {
	assert.match(parseGallery("{", new Set()).problems[0], /^is not JSON/);
	for (const list of [[], {}, { items: {} }, null])
		assert.match(parse(list).problems[0], /a list "items"/);
});
