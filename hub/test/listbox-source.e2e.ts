/**
 * FOX-92: the slash menu (composer.ts) and <fox-multi-select> share one
 * light <fox-listbox>: neither keeps its own active index or ↑↓ handling,
 * their duplicate option-row styles are gone in favour of listbox.css,
 * and web-components.md lists fox-listbox instead of the F4 candidate.
 *
 * Not a *.test.ts: only .fox/test-e2e runs it.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	COMPONENTS_MD,
	checkComponents,
	entries,
	section,
} from "./web-rules.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const src = (p: string) => readFileSync(`${ROOT}${p}`, "utf8");
/** The source without comments, so a comment naming a token does not count. */
const code = (p: string) =>
	src(p)
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:])\/\/.*$/gm, "$1");

test("composer.ts and multi-select.ts keep no active index and no ↑↓ handling of their own; both use fox-listbox [FOX-92 AC5]", () => {
	const problems: string[] = [];
	for (const f of ["hub/web/src/composer.ts", "hub/web/src/multi-select.ts"]) {
		const c = code(f);
		if (/ArrowDown|ArrowUp/.test(c)) problems.push(`${f}: ArrowDown/ArrowUp`);
		if (/#active\b/.test(c)) problems.push(`${f}: #active field`);
		if (/scrollToActive|scrollIntoView/.test(c))
			problems.push(`${f}: scrolls its own active option`);
		if (!/fox-listbox/.test(c)) problems.push(`${f}: does not use fox-listbox`);
	}
	assert.deepEqual(problems, []);
});

test("app.css has no .slash-menu option rules, multi-select.css no .ms-opt / .ms-list li rules; listbox.css exists with the option rows [FOX-92 AC5]", () => {
	const problems: string[] = [];
	const app = src("hub/web/assets/app.css");
	if (/\.slash-menu\s+(li|\[role=["']?option)/.test(app))
		problems.push("app.css: .slash-menu option rule");
	if (/\.slash-menu\s+li\.active|\.slash-menu\s+\.active/.test(app))
		problems.push("app.css: .slash-menu active rule");
	const ms = src("hub/web/assets/multi-select.css");
	if (/\.ms-opt\b/.test(ms)) problems.push("multi-select.css: .ms-opt rule");
	if (/\.ms-list\s+li\b/.test(ms))
		problems.push("multi-select.css: .ms-list li rule");
	const path = `${ROOT}hub/web/assets/listbox.css`;
	if (!existsSync(path)) problems.push("hub/web/assets/listbox.css missing");
	else if (!/option|fox-listbox/.test(readFileSync(path, "utf8")))
		problems.push("listbox.css: no option-row rules");
	assert.deepEqual(problems, []);
});

test("web-components.md lists fox-listbox as light DOM with the reason (aria-activedescendant, tree scope), drops the F4 candidate, and passes the web-rules check [FOX-92 AC5]", async () => {
	const md = src(COMPONENTS_MD).replace(/\r\n/g, "\n");
	const entry = entries(section(md, "列表")).find(
		(e) => e.name === "fox-listbox",
	);
	assert.ok(entry, "a `### `fox-listbox`` section under 列表");
	assert.match(entry.fields.get("檔案") ?? "", /`hub\/web\/src\/[\w-]+\.ts`/);
	const dom = entry.fields.get("DOM") ?? "";
	assert.match(dom, /^light/, `DOM line: ${dom}`);
	assert.match(dom, /aria-activedescendant/, "says why light");
	assert.match(
		dom,
		/tree scope|shadow/i,
		"names the tree scope / shadow limit",
	);
	const candidates = section(md, "Shadow 候選");
	assert.doesNotMatch(candidates, /FOX-60 F4/, "F4 candidate removed");
	assert.doesNotMatch(
		candidates,
		/### 下拉選項清單/,
		"listbox candidate removed",
	);
	assert.deepEqual(await checkComponents(ROOT), []);
});
