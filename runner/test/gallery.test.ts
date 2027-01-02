import assert from "node:assert/strict";
import { test } from "node:test";
import { parseGallery } from "../src/gallery.ts";

const parse = (list: unknown) =>
	parseGallery(
		JSON.stringify(list),
		new Set(["ash"]),
		new Set(["docs/a.md", "lore/b.md", "src/a.ts"]),
	);

test("a gallery's good items are kept in their order", () => {
	const items = [
		{ title: "Hill", path: "art/hill.png" },
		{ title: "Wave", path: "art/wave.json", character: "ash" },
		{ title: "Run", path: "art/run.webp", frame: { width: 64, ms: 80 } },
		{ title: "Jump", path: "art/j.webp", frame: { width: 64, ms: [80, 90] } },
		{ title: "Rig", path: "art/rig.webp", keyword: "rigging" },
	];
	assert.deepEqual(parse({ items }), { items, docs: [], problems: [] });
});

test("a gallery's good docs are kept in their order, with or without items", () => {
	const docs = [
		{ title: "B", path: "lore/b.md", group: "History" },
		{ title: "A", path: "docs/a.md" },
	];
	assert.deepEqual(parse({ docs }), { items: [], docs, problems: [] });
});

test("a doc with a problem is left out and named; the others stay", () => {
	const good = { title: "A", path: "docs/a.md" };
	for (const [bad, why] of [
		[{ path: "lore/b.md" }, /^doc 2 needs a title/],
		[{ title: "B" }, /^doc 2 \(B\) needs a path/],
		[{ title: "B", path: "src/a.ts" }, /src\/a.ts, which is not a .md file/],
		[{ title: "B", path: "docs/gone.md" }, /gone.md, which is not a file on/],
		[{ title: "B", path: "docs/../docs/a.md" }, /which is not a file on/],
		[{ title: "B", path: "docs/a.md" }, /a.md, which is listed already/],
		[{ title: "B", path: "lore/b.md", group: " " }, /group that is not a name/],
		[{ title: "B", path: "lore/b.md", character: "ash" }, /field "character"/],
	] as const) {
		const { docs, problems } = parse({ docs: [good, bad] });
		assert.deepEqual(docs, [good]);
		assert.equal(problems.length, 1);
		assert.match(problems[0], why);
	}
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
		[{ ...good, keyword: " " }, /has a keyword that is not a name/],
		[{ ...good, keyword: 3 }, /has a keyword that is not a name/],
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
	assert.match(
		parseGallery("{", new Set(), new Set()).problems[0],
		/^is not JSON/,
	);
	for (const list of [[], {}, { items: {} }, { items: [], docs: {} }, null])
		assert.match(parse(list).problems[0], /a list "items"/);
});
