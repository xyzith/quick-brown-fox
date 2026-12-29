/**
 * FOX-51: checks that the two .claude/rules lists (web-components.md,
 * web-utils.md) match the code in hub/web/src. Pure over a repo root, so
 * tests can point it at a temp copy with a stray element or export.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export const COMPONENTS_MD = ".claude/refs/web-components.md";
export const UTILS_MD = ".claude/refs/web-utils.md";
const SRC = "hub/web/src";

/** A markdown file under `root`, with LF line endings. */
export async function readMd(root: string, path: string): Promise<string> {
	return (await readFile(join(root, path), "utf8")).replace(/\r\n/g, "\n");
}

/** The frontmatter's `paths:` entries ([] when there is none). */
export function frontmatterPaths(md: string): string[] {
	const fm = /^---\n([\s\S]*?)\n---\n/.exec(md);
	if (!fm) return [];
	const block = /^paths:\s*\n((?:[ \t]+-.*\n?)*)/m.exec(fm[1]);
	if (!block) return [];
	return [...block[1].matchAll(/-\s*["']?([^"'\n]+?)["']?\s*$/gm)].map(
		(m) => m[1],
	);
}

/** The `## <heading>` section's text, up to the next `## ` or the end ("" when there is none). */
export function section(md: string, heading: string): string {
	const i = md.indexOf(`\n## ${heading}\n`);
	if (i < 0) return "";
	const body = md.slice(i + heading.length + 5);
	const end = body.search(/^## /m);
	return end < 0 ? body : body.slice(0, end);
}

interface Entry {
	name: string;
	/** `- key：value` lines of the entry's section. */
	fields: Map<string, string>;
}

/** Every `### \`name\`` section and its `- key：value` lines. */
export function entries(md: string): Entry[] {
	const out: Entry[] = [];
	const parts = md.split(/^### `([^`]+)`.*$/m);
	for (let i = 1; i < parts.length; i += 2) {
		const fields = new Map<string, string>();
		for (const m of parts[i + 1].matchAll(/^- ([^：\n]+)：(.+)$/gm))
			fields.set(m[1].trim(), m[2].trim());
		out.push({ name: parts[i], fields });
	}
	return out;
}

/** A field's first `code` span (the path), else the value as it is. */
const unquote = (v: string | undefined) => v && (/`([^`]+)`/.exec(v)?.[1] ?? v);

/** hub/web/src path → its source. */
async function webSources(root: string): Promise<Map<string, string>> {
	const files = (await readdir(join(root, SRC), { recursive: true })).filter(
		(f) => f.endsWith(".ts"),
	);
	const out = new Map<string, string>();
	for (const f of files.sort())
		out.set(`${SRC}/${f}`, await readFile(join(root, SRC, f), "utf8"));
	return out;
}

/** Tag → the files with a `customElements.define("fox-…", …)` of it in hub/web/src. */
export async function definedElements(
	root: string,
): Promise<Map<string, string[]>> {
	const out = new Map<string, string[]>();
	for (const [file, src] of await webSources(root))
		for (const m of src.matchAll(
			/customElements\.define\(\s*["'](fox-[^"']+)["']/g,
		))
			out.set(m[1], [...(out.get(m[1]) ?? []), file]);
	return out;
}

const COMPONENT_FIELDS = ["檔案", "DOM", "用途", "介面"];
const UTIL_FIELDS = ["檔案", "簽名", "用途"];

/** One problem per name listed more than once. */
function duplicates(list: Entry[]): string[] {
	const seen = new Set<string>();
	const twice = new Set<string>();
	for (const e of list) (seen.has(e.name) ? twice : seen).add(e.name);
	return [...twice].map((n) => `${n} 列了不只一次`);
}

function missingFields(e: Entry, keys: string[]): string[] {
	return keys
		.filter((k) => !e.fields.get(k))
		.map((k) => `${e.name}：缺少「${k}」`);
}

/** What is wrong with web-components.md against the code; [] = in step. */
export async function checkComponents(root: string): Promise<string[]> {
	const md = await readMd(root, COMPONENTS_MD);
	const sources = await webSources(root);
	const defined = await definedElements(root);
	const listed = entries(md);
	const names = new Set(listed.map((e) => e.name));
	const problems = duplicates(listed);
	for (const [tag, files] of defined) {
		if (files.length > 1)
			problems.push(`${tag} 定義了不只一次：${files.join("、")}`);
		if (!names.has(tag))
			problems.push(`${tag} 未列入 ${COMPONENTS_MD}（定義在 ${files[0]}）`);
	}
	for (const e of listed) {
		const file = defined.get(e.name)?.[0];
		if (!file) {
			problems.push(
				`${e.name} 是多餘的：${SRC} 沒有 customElements.define("${e.name}")`,
			);
			continue;
		}
		problems.push(...missingFields(e, COMPONENT_FIELDS));
		const said = unquote(e.fields.get("檔案"));
		if (said && said !== file)
			problems.push(`${e.name}：檔案寫 ${said}，實際在 ${file}`);
		const dom = e.fields.get("DOM");
		if (!dom) continue;
		const mark = /^(shadow|light)\b/.exec(dom)?.[1];
		const shadow = /\battachShadow\(/.test(sources.get(file) ?? "");
		if (!mark)
			problems.push(`${e.name}：DOM 要寫 shadow 或 light（寫的是 ${dom}）`);
		else if ((mark === "shadow") !== shadow)
			problems.push(
				`${e.name}：DOM 標 ${mark}，但 ${file} ${shadow ? "有" : "沒有"} attachShadow`,
			);
	}
	return problems;
}

/** Whether `src` exports `name` (declaration or export list). */
function exportsName(src: string, name: string): boolean {
	const n = name.replace(/[$]/g, "\\$");
	const decl = new RegExp(
		`^export\\s+(?:async\\s+)?(?:function\\*?|const|let|var|class)\\s+${n}\\b`,
		"m",
	);
	const named = (list: string) =>
		list.split(",").some(
			(p) =>
				p
					.trim()
					.replace(/^type\s+/, "")
					.split(/\s+as\s+/)
					.pop() === name,
		);
	return (
		decl.test(src) ||
		[...src.matchAll(/^export\s*\{([^}]*)\}/gm)].some((m) => named(m[1]))
	);
}

/** What is wrong with web-utils.md against the code; [] = in step. */
export async function checkUtils(root: string): Promise<string[]> {
	const md = await readMd(root, UTILS_MD);
	const sources = await webSources(root);
	const listed = entries(md);
	const problems = duplicates(listed);
	for (const e of listed) {
		problems.push(...missingFields(e, UTIL_FIELDS));
		const file = unquote(e.fields.get("檔案"));
		if (!file) continue;
		// Shared helpers the web imports live outside hub/web/src (FOX-87).
		const src =
			sources.get(file) ??
			(await readFile(join(root, file), "utf8").catch(() => undefined));
		if (src === undefined) problems.push(`${e.name}：檔案 ${file} 不存在`);
		else if (!exportsName(src, e.name))
			problems.push(`${e.name}：${file} 沒有 export ${e.name}`);
	}
	return problems;
}

// ---- FOX-84: buttons ----

const WEB_MD = ".claude/rules/web.md";
const APP_CSS = "hub/web/assets/app.css";
const BUTTON_BLOCK_START = "/* === 按鈕 === */";
const BUTTON_BLOCK_END = "/* === 按鈕 end === */";

/** The properties that make a button's look (FOX-84 AC7); layout is free. */
const LOOK =
	/^(?:padding(?:-[a-z-]+)?|font|font-size|background(?:-[a-z-]+)?|border(?:-[a-z-]+)?|color)$/;

/** The variant classes web.md's 按鈕 section lists on its 「- 變體：」 line. */
async function buttonVariants(root: string): Promise<string[]> {
	const md = await readMd(root, WEB_MD);
	const line = /^- 變體：(.+)$/m.exec(md)?.[1] ?? "";
	// The list ends at its 。 (what follows is about stacking them).
	return [...line.split("。")[0].matchAll(/`([a-z][\w-]*)`/g)].map((m) => m[1]);
}

/** Classes of the `<button>`s hub/web/src makes: every `"button.a.b"` spec, class → the files. */
async function buttonClasses(root: string): Promise<Map<string, string[]>> {
	const out = new Map<string, string[]>();
	for (const [file, src] of await webSources(root))
		for (const m of src.matchAll(/["'`]button((?:\.[\w-]+)+)["'`]/g))
			for (const c of m[1].slice(1).split("."))
				if (!out.get(c)?.includes(file))
					out.set(c, [...(out.get(c) ?? []), file]);
	return out;
}

interface CssRule {
	selector: string;
	/** Property names it sets. */
	props: string[];
	/** Inside the button block. */
	inBlock: boolean;
}

/** Every innermost rule of app.css (comments dropped; @media bodies included, @keyframes steps too). */
async function cssRules(root: string): Promise<CssRule[]> {
	const raw = (await readFile(join(root, APP_CSS), "utf8")).replace(
		/\r\n/g,
		"\n",
	);
	const start = raw.indexOf(BUTTON_BLOCK_START);
	const end = raw.indexOf(BUTTON_BLOCK_END);
	// Same length, so the offsets stay those of `raw`.
	const css = raw.replace(/\/\*[\s\S]*?\*\//g, (c) => " ".repeat(c.length));
	const out: CssRule[] = [];
	for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
		// Where its `{` is: a comment just before it is spaces in `css`.
		const at = (m.index ?? 0) + m[1].length;
		const props = [...m[2].matchAll(/(?:^|;)\s*([a-z-]+)\s*:/g)].map(
			(p) => p[1],
		);
		for (const sel of m[1].split(","))
			if (sel.trim())
				out.push({
					selector: sel.trim().replace(/\s+/g, " "),
					props,
					inBlock: start >= 0 && end > start && at > start && at < end,
				});
	}
	return out;
}

/** The last compound selector, without pseudo-classes / elements (and what their parentheses hold). */
function subject(selector: string): string {
	let s = selector;
	while (/\([^()]*\)/.test(s)) s = s.replace(/\([^()]*\)/g, "");
	const last = s.split(/\s*[\s>+~]\s*/).pop() ?? "";
	return last.replace(/::?[\w-]+/g, "");
}

/** Whether a rule's subject is a button: `button`, a tab bar link (FOX-306), or no element name and a class `buttons` holds. */
function onButton(selector: string, buttons: Set<string>): boolean {
	const s = subject(selector);
	const tag = /^[a-z][\w-]*/i.exec(s)?.[0];
	if (tag)
		return tag === "button" || (tag === "a" && selector.includes("nav.tabs "));
	return [...s.matchAll(/\.([\w-]+)/g)].some((m) => buttons.has(m[1]));
}

/** What breaks FOX-84 AC7: rules outside the button block that set a button's look; [] = fine. */
export async function checkButtonStyles(root: string): Promise<string[]> {
	const raw = await readFile(join(root, APP_CSS), "utf8");
	const problems: string[] = [];
	const lines = raw.split(/\r?\n/).map((l) => l.trim());
	for (const mark of [BUTTON_BLOCK_START, BUTTON_BLOCK_END])
		if (lines.filter((l) => l === mark).length !== 1)
			problems.push(`${APP_CSS} 要剛好一行 ${mark}`);
	if (problems.length) return problems;
	const buttons = new Set((await buttonClasses(root)).keys());
	for (const r of await cssRules(root)) {
		if (r.inBlock || !onButton(r.selector, buttons)) continue;
		const look = r.props.filter((p) => LOOK.test(p));
		if (look.length)
			problems.push(
				`${r.selector}：按鈕的外觀（${look.join("、")}）要寫在按鈕區塊裡，區塊外只放版面`,
			);
	}
	return problems;
}

/** What breaks FOX-84 AC8: a button class with a look of its own that is not a listed variant; [] = fine. */
export async function checkButtonClasses(root: string): Promise<string[]> {
	const variants = new Set(await buttonVariants(root));
	const problems: string[] = [];
	if (!variants.size)
		problems.push(`${WEB_MD} 沒有列出按鈕變體（「- 變體：」）`);
	const rules = await cssRules(root);
	for (const [c, files] of await buttonClasses(root)) {
		if (variants.has(c)) continue;
		const styled = rules.some(
			(r) =>
				onButton(r.selector, new Set([c])) &&
				new RegExp(`\\.${c}(?![\\w-])`).test(subject(r.selector)) &&
				r.props.some((p) => LOOK.test(p)),
		);
		if (styled)
			problems.push(
				`${c}（${files.join("、")}）：按鈕的外觀 class 只能是 ${WEB_MD} 列的變體`,
			);
	}
	return problems;
}

/** Unicode characters used as icons before FOX-85: the UI draws these with Lucide icons (icon() in dom.ts) instead. */
export const ICON_CHARS = "‹›✕×▾▴✓✔✖✗▸▹◂▼▲▶◀";

/** What breaks FOX-85 AC7: an icon-like Unicode character anywhere in hub/web/src (comments too); [] = fine. */
export async function checkIconChars(root: string): Promise<string[]> {
	const problems: string[] = [];
	for (const [file, src] of await webSources(root))
		for (const [i, line] of src.split("\n").entries())
			for (const ch of line)
				if (ICON_CHARS.includes(ch))
					problems.push(
						`${file}:${i + 1}：「${ch}」當圖示用，改用 icon()（Lucide，見 ${WEB_MD} 的圖示）`,
					);
	return problems;
}
