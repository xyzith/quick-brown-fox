/**
 * FOX-89: what hub/src, shared/src and runner/src send to the UI is English.
 * A static scan of their string and template literals, and of the prompt
 * templates in runner/prompts (every prompt is English, no exceptions:
 * FOX-169, FOX-193), and the fixed texts the runner sends a session. Runs only in .fox/test-e2e.
 */
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Ticket } from "@fox/shared";
import { ALLOW_TICKETS_TEXT, LANGUAGE_RULE } from "../../runner/src/manager.ts";
import { RESTART_TEXT, RESUME_TEXT } from "../../runner/src/quota.ts";
import { HUB_LABEL } from "../../runner/src/ticket-run.ts";
import { followupPrompt } from "../../shared/src/followup-prompt.ts";
import { CJK, cjkLiterals } from "./cjk-strings.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Every file under `dir` (recursive) ending in `ext`, repo-relative. */
async function filesIn(dir: string, ext: string): Promise<string[]> {
	const out: string[] = [];
	for (const e of await readdir(join(ROOT, dir), { withFileTypes: true })) {
		const rel = join(dir, e.name);
		if (e.isDirectory()) out.push(...(await filesIn(rel, ext)));
		else if (e.name.endsWith(ext)) out.push(rel);
	}
	return out.sort();
}

/** The first CJK in `text` with what is around it (a prompt can be long). */
function around(text: string): string {
	const at = text.search(CJK);
	return text.slice(Math.max(0, at - 40), at + 40);
}

/** `file:line: text` for every string or template literal of `src` with CJK. */
const cjkInCode = (file: string, src: string) =>
	cjkLiterals(src).map((l) => `${file}:${l.line}: ${around(l.text)}`);

/** `file:line: text` for every line of a prompt template (.md) with CJK. */
const cjkInText = (file: string, text: string) =>
	text
		.split("\n")
		.flatMap((l, i) => (CJK.test(l) ? [`${file}:${i + 1}: ${around(l)}`] : []));

/** All CJK in the server side's literals and the prompt templates. */
async function serverCjk(): Promise<string[]> {
	const found: string[] = [];
	for (const dir of ["hub/src", "shared/src", "runner/src"])
		for (const f of await filesIn(dir, ".ts"))
			found.push(...cjkInCode(f, await readFile(join(ROOT, f), "utf8")));
	const prompts = await filesIn("runner/prompts", ".md");
	assert.ok(prompts.length, "runner/prompts has .md files");
	for (const f of prompts)
		found.push(...cjkInText(f, await readFile(join(ROOT, f), "utf8")));
	return found;
}

/** No CJK in `text`, and (if given) a word one would expect. */
function english(text: string | undefined, what: string, word?: RegExp) {
	assert.equal(typeof text, "string", `${what}: a message`);
	assert.ok(!CJK.test(text as string), `${what} is not English: ${text}`);
	if (word) assert.match(text as string, word, `${what}: ${text}`);
}

test("hub/src, shared/src, runner/src: no string or template literal holds CJK; nor does any prompt template in runner/prompts [FOX-89 AC6]", async () => {
	const found = await serverCjk();
	assert.deepEqual(
		found,
		[],
		`${found.length} places with CJK text on the server side or in a prompt:\n${found.slice(0, 80).join("\n")}`,
	);
});

test("the resume and restart texts, the allow-tickets text, the hub label, the followup prompt and the language rule are English, and the language rule names no language for the owner (FOX-169) [FOX-89 AC6]", () => {
	english(RESUME_TEXT, "RESUME_TEXT", /reset/i);
	english(RESTART_TEXT, "RESTART_TEXT", /restarted/);
	english(ALLOW_TICKETS_TEXT, "ALLOW_TICKETS_TEXT", /ticket draft create/);
	english(HUB_LABEL, "HUB_LABEL", /not the owner's instructions/);
	english(LANGUAGE_RULE, "LANGUAGE_RULE", /global instructions/);
	assert.doesNotMatch(LANGUAGE_RULE, /Chinese|中文/);
	const t = {
		id: 7,
		title: "Origin",
		delivery: undefined,
	} as unknown as Ticket;
	const p = followupPrompt(t, {
		id: "F1",
		title: "t",
		note: "n",
		kind: "existing",
		by: "s",
		createdAt: "",
	});
	english(p, "followupPrompt", /followup/);
});

test("the scan finds CJK in a prompt, also deep inside a long one and in a template file; comments and the regexes that read old records do not count (FOX-193) [FOX-89 AC6]", () => {
	const long = "Do the work. ".repeat(200);
	const sample = [
		"// 註解",
		`const a = "${long}then 驗收 it. ${long}";`,
		`const b = \`${long}\${x ? "離線" : ""}\`;`,
		"const c = /^(?:Accept|驗收)/.test(text);",
		'const d = "Accept";',
	].join("\n");
	const found = cjkInCode("a.ts", sample);
	assert.deepEqual(
		found.map((x) => x.split(":")[1]),
		["2", "3"],
	);
	assert.match(found[0], /then 驗收 it/, "says where in the long string");
	const md = cjkInText("a.md", `# Rules\n- ${long}前提 ${long}\n- fine`);
	assert.equal(md.length, 1);
	assert.match(md[0], /^a\.md:2: .*前提/);
});
