/**
 * FOX-91: chat.ts (封存) and session-list.ts (全部封存…) keep no asking
 * state or confirm / cancel buttons of their own; they and the other two
 * places (runners.ts 撤銷, ticket-detail.ts 取消工單) use one generic light
 * confirm element, listed in web-components.md with why it is light, and
 * the FOX-60 F3 candidate is gone.
 *
 * Not a *.test.ts: only .fox/test-e2e runs it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
const md = () => src(COMPONENTS_MD).replace(/\r\n/g, "\n");
/** The listed confirm element (a tag with "confirm" in it), if any. */
const confirmEntry = () =>
	entries(section(md(), "列表")).find((e) => /^fox-[\w-]*confirm/.test(e.name));

test("chat.ts and session-list.ts keep no asking state or confirm/cancel toggling of their own; they, runners.ts and ticket-detail.ts use the confirm element [FOX-91 AC7]", () => {
	const entry = confirmEntry();
	assert.ok(entry, "a confirm element listed in web-components.md");
	const tag = entry.name;
	const problems: string[] = [];
	const own: Record<string, RegExp[]> = {
		"hub/web/src/chat.ts": [
			/#archiveAsking\b/,
			/#askArchive\b/,
			/\barchiveYes\b/,
			/\barchiveNo\b/,
		],
		"hub/web/src/session-list.ts": [
			/#bulkAsking\b/,
			/#askBulk\b/,
			/\bbulk\.(yes|no)\b/,
		],
	};
	for (const [f, bad] of Object.entries(own)) {
		const c = code(f);
		for (const re of bad) if (re.test(c)) problems.push(`${f}: ${re.source}`);
	}
	for (const f of [
		"hub/web/src/chat.ts",
		"hub/web/src/session-list.ts",
		// 撤銷 lives on the runner cards since FOX-105.
		"hub/web/src/runner-card.ts",
		"hub/web/src/ticket-detail.ts",
	])
		if (!code(f).includes(tag)) problems.push(`${f}: does not use ${tag}`);
	// 撤銷's browser confirm() dialog is replaced by the two steps (D1).
	for (const f of ["hub/web/src/runners.ts", "hub/web/src/runner-card.ts"])
		if (
			/(?<![.\w-])confirm\s*\(|(globalThis|window|\))\s*\.confirm\b/.test(
				code(f),
			)
		)
			problems.push(`${f}: still asks confirm()`);
	assert.deepEqual(problems, []);
});

test("web-components.md lists the confirm element as light DOM with the reason (app.css's button styles cannot reach into shadow), drops the F3 candidate, and passes the web-rules check [FOX-91 AC7]", async () => {
	const entry = confirmEntry();
	assert.ok(entry, "a `### `fox-…confirm…`` section under 列表");
	assert.match(entry.fields.get("檔案") ?? "", /`hub\/web\/src\/[\w-]+\.ts`/);
	const dom = entry.fields.get("DOM") ?? "";
	assert.match(dom, /^light/, `DOM line: ${dom}`);
	assert.match(dom, /shadow/i, "says it would be shadow by the rule");
	assert.match(dom, /app\.css|按鈕/, "names the button styles as the reason");
	const candidates = section(md(), "Shadow 候選");
	assert.doesNotMatch(candidates, /FOX-60 F3/, "F3 candidate removed");
	assert.doesNotMatch(
		candidates,
		/### 兩段式確認按鈕/,
		"two-step confirm candidate removed",
	);
	assert.deepEqual(await checkComponents(ROOT), []);
});
