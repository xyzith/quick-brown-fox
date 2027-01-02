import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMarkdown } from "../web/src/markdown.ts";
import { termSpan } from "../web/src/report-terms.ts";

const TERMS = "- **Mulch**：a cover for soil\n- **Loam**: good soil";
const span = (...blocks: string[]) =>
	termSpan(parseMarkdown(blocks.join("\n\n")));

test("the terms take the heading over them along, never the report's title", () => {
	assert.deepEqual(span("# Day", "## Words", TERMS, "## Beds", "Text"), {
		from: 1,
		to: 3,
	});
	assert.deepEqual(span("# Day", TERMS, "## Beds", "Text"), {
		from: 1,
		to: 2,
	});
	assert.deepEqual(span("# Day", TERMS, "# Beds", "Text"), {
		from: 1,
		to: 2,
	});
	assert.deepEqual(span("## Words", TERMS, "### Beds", "Text"), {
		from: 0,
		to: 2,
	});
});

test("a later list of names with brackets does not hide the terms", () => {
	const news = "- **Spade** (v2): out today\n- **Rake**（new）：sold out";
	assert.deepEqual(span("# Day", "## Words", TERMS, "## News", news), {
		from: 1,
		to: 3,
	});
});

test("a report whose every list is of names with brackets has no terms", () => {
	const news = "- **Spade** (v2): out today\n- **Rake** (v3): sold out";
	assert.equal(span("# Day", "## New", news, "## Old", news), undefined);
});

test("only a first list whose every item is a term counts", () => {
	assert.equal(span("Text", "- 原文：a link", "More", TERMS), undefined);
	assert.equal(span("Text", `${TERMS}\n- plain`), undefined);
	assert.equal(span("Text", "- **Mulch** is a cover"), undefined);
	assert.equal(span("Text", "1. **Mulch**：a cover"), undefined);
	assert.equal(span("Text"), undefined);
});

test("a page of terms, or of entries in the same form, stays whole", () => {
	assert.equal(span("# Words", TERMS), undefined);
	assert.equal(span("# Words", "Intro", TERMS, "---"), undefined);
	assert.equal(
		span("# Words", "Intro", "## A", TERMS, "## B", TERMS),
		undefined,
	);
	assert.equal(span("# Words", "## A", TERMS, "## B", TERMS), undefined);
});
