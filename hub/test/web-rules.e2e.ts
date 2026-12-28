/**
 * FOX-51: the front end's component and shared-utility lists in
 * .claude/rules stay in step with hub/web/src. Runs only in
 * .fox/test-e2e (FOX-67: a *.e2e.ts, not a hub unit test).
 */
import assert from "node:assert/strict";
import {
	appendFile,
	cp,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	COMPONENTS_MD,
	checkComponents,
	checkUtils,
	definedElements,
	entries,
	frontmatterPaths,
	readMd,
	section,
	UTILS_MD,
} from "./web-rules.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (p: string) => readMd(ROOT, p);

/** Runs `f` on a temp repo root with hub/web/src, shared/src, .claude/rules and .claude/refs copied in. */
async function withRepoCopy(f: (dir: string) => Promise<void>) {
	const dir = await mkdtemp(join(tmpdir(), "fox-web-rules-"));
	try {
		for (const d of [
			"hub/web/src",
			"shared/src",
			".claude/rules",
			".claude/refs",
		])
			await cp(join(ROOT, d), join(dir, d), { recursive: true });
		await f(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("web-components.md: a ref with no paths: (FOX-113), one section per fox- element with tag, file, purpose and interface [FOX-51 AC1]", async () => {
	const md = await read(COMPONENTS_MD);
	assert.deepEqual(frontmatterPaths(md), []);
	const defined = await definedElements(ROOT);
	assert.ok(defined.size >= 19, `found ${defined.size} elements`);
	// Every defined tag has a section with 檔案 (matching), 用途 and 介面.
	assert.deepEqual(await checkComponents(ROOT), []);
});

test("web-utils.md: a ref with no paths: (FOX-113), the shared functions with file, signature and purpose, no single-area ones [FOX-51 AC2]", async () => {
	const md = await read(UTILS_MD);
	assert.deepEqual(frontmatterPaths(md), []);
	const names = entries(md).map((e) => e.name);
	// The first list, as the owner agreed it (FOX-51).
	for (const n of [
		"el",
		"setText",
		"showText",
		"reconcile",
		"api",
		"parseRoute",
		"routeHash",
		"ticketHref",
		"sessionHref",
		"navigate",
		"lastRepo",
		"rememberRepo",
		"repoSelect",
		"emit",
		"dateTimeText",
	])
		assert.ok(names.includes(n), `${n} listed`);
	// Single-area helpers stay out.
	for (const n of [
		"renderMarkdown",
		"parseMarkdown",
		"highlight",
		"sessionState",
		"prioIcon",
		"depsText",
		"hhmm",
	])
		assert.ok(!names.includes(n), `${n} not listed`);
	// Every entry has 檔案 (exporting it), 簽名 and 用途.
	assert.deepEqual(await checkUtils(ROOT), []);
});

test("a new fox-foo element missing from web-components.md fails the check, naming fox-foo [FOX-51 AC4]", () =>
	withRepoCopy(async (dir) => {
		await writeFile(
			join(dir, "hub/web/src/foo.ts"),
			'class FoxFoo extends HTMLElement {}\ncustomElements.define("fox-foo", FoxFoo);\n',
		);
		const problems = await checkComponents(dir);
		assert.equal(problems.length, 1, problems.join("\n"));
		assert.match(problems[0], /fox-foo 未列入/);
	}));

test("a tag listed in web-components.md that no longer exists fails the check as superfluous [FOX-51 AC5]", () =>
	withRepoCopy(async (dir) => {
		await appendFile(
			join(dir, COMPONENTS_MD),
			"\n### `fox-ghost`\n\n- 檔案：`hub/web/src/ghost.ts`\n- 用途：gone.\n- 介面：none.\n",
		);
		const problems = await checkComponents(dir);
		assert.equal(problems.length, 1, problems.join("\n"));
		assert.match(problems[0], /fox-ghost 是多餘的/);
		await appendFile(
			join(dir, COMPONENTS_MD),
			"\n### `fox-quota`\n\n- 檔案：`hub/web/src/quota.ts`\n- 用途：again.\n- 介面：again.\n",
		);
		assert.ok((await checkComponents(dir)).includes("fox-quota 列了不只一次"));
	}));

test("a function in web-utils.md its file no longer exports fails the check, naming it [FOX-51 AC6]", () =>
	withRepoCopy(async (dir) => {
		const dom = join(dir, "hub/web/src/dom.ts");
		const src = await readFile(dom, "utf8");
		await writeFile(
			dom,
			src.replace("export function showText(", "export function showTextNow("),
		);
		const problems = await checkUtils(dir);
		assert.equal(problems.length, 1, problems.join("\n"));
		assert.match(problems[0], /^showText：.*沒有 export showText$/);
	}));

test("each web-components.md section has a 「DOM：shadow／light」 line that matches the code (attachShadow ⇔ shadow); a flipped or missing mark fails, naming the element [FOX-57 AC7]", async () => {
	const listed = entries(await read(COMPONENTS_MD));
	assert.ok(listed.length >= 19);
	for (const e of listed)
		assert.match(e.fields.get("DOM") ?? "", /^(shadow|light)\b/, e.name);
	const shadow = listed
		.filter((e) => e.fields.get("DOM")?.startsWith("shadow"))
		.map((e) => e.name);
	assert.deepEqual(shadow, ["fox-multi-select", "fox-tag", "fox-toast"]);
	assert.deepEqual(await checkComponents(ROOT), []);
	assert.match(
		section(await read(COMPONENTS_MD), "規則"),
		/DOM：shadow／light/,
	);
	await withRepoCopy(async (dir) => {
		const md = join(dir, COMPONENTS_MD);
		const text = await readFile(md, "utf8");
		await writeFile(
			md,
			text
				.replace(/(### `fox-multi-select`[\s\S]*?- DOM：)shadow/, "$1light")
				.replace(/(### `fox-quota`[\s\S]*?- DOM：)light/, "$1shadow")
				.replace(/(### `fox-diff`[\s\S]*?)- DOM：light[^\n]*\n/, "$1"),
		);
		assert.deepEqual((await checkComponents(dir)).sort(), [
			"fox-diff：缺少「DOM」",
			"fox-multi-select：DOM 標 light，但 hub/web/src/multi-select.ts 有 attachShadow",
			"fox-quota：DOM 標 shadow，但 hub/web/src/quota.ts 沒有 attachShadow",
		]);
	});
});
// ---- FOX-60 ----

const asset = (f: string) => readFile(join(ROOT, "hub/web/assets", f), "utf8");
/** Every selector in a css file (comments dropped). */
const selectors = (css: string) =>
	[...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{[^{}]*\}/g)]
		.flatMap((m) => m[1].split(","))
		.map((x) => x.trim())
		.filter(Boolean);

test("app.css has no .tag, .tag-*, .badge or .runner-tag rule; fox-tag's styles are in tag.css; multi-select.css has no .ms-tag / .ms-x; web-components.md lists fox-tag as shadow; the 前端規則 (.claude/rules/web.md) let a generic shadow element hold other generic shadow elements [FOX-60 AC7]", async () => {
	const app = selectors(await asset("app.css"));
	const old = app.filter((x) => /\.(tag|badge|runner-tag)\b|\.tag-/.test(x));
	assert.deepEqual(old, [], "no old tag rule in app.css");
	const tag = await asset("tag.css");
	assert.match(tag, /:host\b/);
	for (const tone of ["muted", "run", "ask", "fresh", "good", "bad", "kw"])
		assert.match(tag, new RegExp(`:host\\(\\[tone="${tone}"\\]\\)`), tone);
	const ms = selectors(await asset("multi-select.css"));
	assert.deepEqual(
		ms.filter((x) => /\.ms-(tag|x)\b/.test(x)),
		[],
		"no .ms-tag / .ms-x in multi-select.css",
	);
	const listed = entries(await read(COMPONENTS_MD));
	const foxTag = listed.find((e) => e.name === "fox-tag");
	assert.ok(foxTag, "web-components.md has fox-tag");
	assert.equal(foxTag.fields.get("檔案"), "`hub/web/src/tag.ts`");
	assert.match(foxTag.fields.get("DOM") ?? "", /^shadow\b/);
	assert.match(foxTag.fields.get("介面") ?? "", /fox-tag-remove/);
	const msSec = listed.find((e) => e.name === "fox-multi-select");
	assert.match(msSec?.fields.get("DOM") ?? "", /^shadow\b/);
	assert.match(msSec?.fields.get("DOM") ?? "", /fox-tag/);
	// The 前端規則 live in .claude/rules/web.md since FOX-58.
	const sec = await read(".claude/rules/web.md");
	assert.match(sec, /可以放其他通用 shadow 元件/);
	assert.match(sec, /不放畫面或領域的 `?fox-`? 元素/);
	assert.deepEqual(await checkComponents(ROOT), []);
});

test("web-components.md's 「Shadow 候選」 lists every candidate the FOX-60 survey found, each with 出現位置, 理由 and its followup; button among them with its variants and the form behaviour to handle [FOX-60 AC8]", async () => {
	const md = await read(COMPONENTS_MD);
	const sec = section(md, "Shadow 候選");
	assert.ok(sec, "a 「Shadow 候選」 section");
	const items = [
		...sec.matchAll(/^### (.+)\n([\s\S]*?)(?=^### |(?![\s\S]))/gm),
	];
	// FOX-91 made the two-step confirm (F3) into <fox-confirm>: one left.
	assert.ok(items.length >= 1, `${items.length} candidates`);
	for (const [, name, body] of items) {
		assert.match(body, /- 出現位置：\S/, `${name}: 出現位置`);
		assert.match(body, /- 理由：\S/, `${name}: 理由`);
		assert.match(body, /- followup：FOX-60 F\d+/, `${name}: followup`);
	}
	// FOX-84 closed the button candidate (F1): buttons stay native.
	assert.ok(
		!items.some(([, name]) => /button/.test(name)),
		"no button candidate",
	);
	// The followups are distinct.
	const ids = items.map(([, , b]) => /followup：FOX-60 (F\d+)/.exec(b)?.[1]);
	assert.equal(new Set(ids).size, ids.length, ids.join());
});
