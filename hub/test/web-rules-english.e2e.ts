/**
 * FOX-88: the web UI's own text is English. hub/web/src has no string or
 * template literal with CJK text (comments do not count), and
 * .claude/rules/web.md states the rule. Runs only in .fox/test-e2e.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cjkInDir, cjkLiterals, literals } from "./cjk-strings.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

test("hub/web/src: no string or template literal holds CJK text; the check catches a planted one and ignores comments [FOX-88 AC1]", async () => {
	// The checker itself, on a made-up sample: it must not pass by finding nothing.
	const sample = [
		"// 註解裡的中文不算",
		"/* 區塊註解：「不算」 */",
		"/** JSDoc 註解 */",
		'const a = "Save";',
		'const b = "儲存";',
		"const c = 'カタカナ';",
		"const d = `#{a} 한국어 #{`nested 漢字`}`;",
		"const e = /['\"]/.test(a) ? `ok #{a}` : 'fine';",
		"const f = x / 2; // 除法後的註解",
		"const g = `#{{ k: 1 }.k} plain`;",
	]
		.join("\n")
		// #{ stands for a template placeholder (a plain string cannot hold one).
		.replaceAll("#{", "$" + "{");
	assert.deepEqual(
		literals(sample).map((l) => l.text),
		[
			"Save",
			"儲存",
			"カタカナ",
			"nested 漢字",
			"\u0000 한국어 \u0000",
			"ok \u0000",
			"fine",
			"\u0000 plain",
		],
		"the tokenizer reads every literal and no comment",
	);
	assert.deepEqual(
		cjkLiterals(sample).map((l) => l.line),
		[5, 6, 7, 7],
		"CJK in literals is caught on its line; comments are not",
	);
	// The real front end.
	const found = await cjkInDir(join(ROOT, "hub/web/src"));
	assert.deepEqual(
		found,
		[],
		`${found.length} literals with CJK text in hub/web/src:\n${found.slice(0, 40).join("\n")}`,
	);
});

test(".claude/rules/web.md states the rule: UI text in English, icons where they say it, no i18n, data and prompts exempt [FOX-88 AC6]", async () => {
	const md = await readFile(join(ROOT, ".claude/rules/web.md"), "utf8");
	const lower = md.toLowerCase();
	const missing: string[] = [];
	if (!/\benglish\b/.test(lower) && !md.includes("英文"))
		missing.push("English (英文)");
	if (!/\bicons?\b/.test(lower) && !md.includes("圖示"))
		missing.push("icon (圖示)");
	if (!/\bi18n\b/.test(lower)) missing.push("i18n");
	if (!/\bprompts?\b/.test(lower)) missing.push("prompt");
	if (!/\bdata\b/.test(lower) && !md.includes("資料"))
		missing.push("data (資料)");
	assert.deepEqual(missing, [], "web.md names every part of the rule");
	// The parts belong to one rule: the i18n mention sits near the English one.
	const at = lower.indexOf("i18n");
	const near = md.slice(Math.max(0, at - 600), at + 600);
	assert.match(
		near,
		/English|英文/i,
		"the i18n line is part of the English-UI rule",
	);
	assert.match(near, /prompt/i, "prompts are named as exempt in that rule");
});
