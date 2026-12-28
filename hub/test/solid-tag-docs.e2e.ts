/**
 * FOX-90: the hand-written 「高」 / 「會衝突」 badge rule is gone from app.css,
 * and web-components.md documents <fox-tag>'s solid look instead of the
 * FOX-60 F2 candidate. Runs only in .fox/test-e2e.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cssBlocks } from "./css-colors.ts";
import { COMPONENTS_MD, entries, readMd } from "./web-rules.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

test("app.css has no rule for .prio-high or span.merge-conflict (div.merge-conflict stays) [FOX-90 AC4]", async () => {
	const css = await readFile(
		new URL("../web/assets/app.css", import.meta.url),
		"utf8",
	);
	const selectors = cssBlocks(css).map((b) => b.selector);
	const badge = selectors.filter((s) =>
		/\.prio-high\b|span\.merge-conflict\b/.test(s),
	);
	assert.deepEqual(badge, [], "badge rules left in app.css");
	assert.ok(
		selectors.some((s) => /div\.merge-conflict\b/.test(s)),
		"the detail's conflict file list keeps its rule",
	);
});

test("web-components.md: the fox-tag section documents the solid look (solid attribute), the 實心 badge candidate (FOX-60 F2) is gone [FOX-90 AC4]", async () => {
	const md = await readMd(ROOT, COMPONENTS_MD);
	const entry = entries(md).find((e) => e.name === "fox-tag");
	assert.ok(entry, "a fox-tag section");
	const tag = entry.fields.get("介面") ?? "";
	assert.match(tag, /`solid`/, "fox-tag names the solid attribute");
	assert.doesNotMatch(md, /實心 badge/);
	assert.doesNotMatch(md, /FOX-60 F2/);
	assert.doesNotMatch(md, /prio-high|span\.merge-conflict/);
});
