/**
 * FOX-84: button styles live in one block of app.css, buttons use only the
 * variants web.md lists, and the docs say so (no shadow <fox-button>, the
 * busy convention and `busyUntil`). Static checks over a repo root
 * (`hub/test/web-rules.ts`), pointed at a temp copy to inject violations.
 * Runs only in .fox/test-e2e (a *.e2e.ts).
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
import { COMPONENTS_MD, readMd, section } from "./web-rules.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const APP_CSS = "hub/web/assets/app.css";
const WEB_MD = ".claude/rules/web.md";
const BLOCK_START = "/* === 按鈕 === */";
const BLOCK_END = "/* === 按鈕 end === */";

/** The FOX-84 checks web-rules.ts is to export (loaded late: each test fails on its own until they exist). */
interface ButtonChecks {
	checkButtonStyles(root: string): Promise<string[]>;
	checkButtonClasses(root: string): Promise<string[]>;
	buttonVariants(root: string): Promise<string[]>;
}
async function checks(): Promise<ButtonChecks> {
	const m = (await import(
		"./web-rules.ts"
	)) as unknown as Partial<ButtonChecks>;
	for (const f of [
		"checkButtonStyles",
		"checkButtonClasses",
		"buttonVariants",
	] as const)
		assert.equal(typeof m[f], "function", `web-rules.ts exports ${f}`);
	return m as ButtonChecks;
}

/** Runs `f` on a temp repo root with hub/web/src, hub/web/assets and .claude/rules copied in. */
async function onRepoCopy(f: (dir: string) => Promise<void>) {
	const dir = await mkdtemp(join(tmpdir(), "fox-web-buttons-"));
	try {
		for (const d of ["hub/web/src", "hub/web/assets", ".claude/rules"])
			await cp(join(ROOT, d), join(dir, d), { recursive: true });
		await f(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** Puts `css` inside the button block of `dir`'s app.css, just before its end line. */
async function intoBlock(dir: string, css: string) {
	const p = join(dir, APP_CSS);
	const text = await readFile(p, "utf8");
	const at = text.indexOf(BLOCK_END);
	assert.ok(at >= 0, `app.css has the line ${BLOCK_END}`);
	await writeFile(p, `${text.slice(0, at)}${css}\n${text.slice(at)}`);
}

// ---- AC7: appearance only inside the button block ----

test("app.css has one button block (start and end comment lines) and no rule outside it sets a button's padding, font, background, border, colour or radius [FOX-84 AC7]", async () => {
	const css = await readFile(join(ROOT, APP_CSS), "utf8");
	const lines = css.split("\n").map((l) => l.trim());
	assert.equal(
		lines.filter((l) => l === BLOCK_START).length,
		1,
		`one ${BLOCK_START} line`,
	);
	assert.equal(
		lines.filter((l) => l === BLOCK_END).length,
		1,
		`one ${BLOCK_END} line`,
	);
	assert.ok(
		lines.indexOf(BLOCK_START) < lines.indexOf(BLOCK_END),
		"start before end",
	);
	const { checkButtonStyles } = await checks();
	assert.deepEqual(await checkButtonStyles(ROOT), []);
});

test("a rule outside the button block that pads a button fails the style check, naming its selector [FOX-84 AC7]", () =>
	onRepoCopy(async (dir) => {
		const { checkButtonStyles } = await checks();
		await appendFile(join(dir, APP_CSS), "\n.foo button { padding: 3px; }\n");
		const problems = await checkButtonStyles(dir);
		assert.equal(problems.length, 1, problems.join("\n"));
		assert.match(problems[0], /\.foo button/);
	}));

test("a rule outside the button block that colours .section-head button fails the style check, naming its selector [FOX-84 AC7]", () =>
	onRepoCopy(async (dir) => {
		const { checkButtonStyles } = await checks();
		await appendFile(
			join(dir, APP_CSS),
			"\n.section-head button { color: var(--bad); }\n",
		);
		const problems = await checkButtonStyles(dir);
		assert.equal(problems.length, 1, problems.join("\n"));
		assert.match(problems[0], /\.section-head button/);
	}));

test("each appearance property outside the block is caught: font-size, background, border-color, border-radius on button selectors [FOX-84 AC7]", () =>
	onRepoCopy(async (dir) => {
		const { checkButtonStyles } = await checks();
		await appendFile(
			join(dir, APP_CSS),
			[
				"",
				".p1 button { font-size: 20px; }",
				"button.p2 { background: var(--panel); }",
				".p3 > button:hover { border-color: var(--bad); }",
				".p4 button.small { border-radius: 0; }",
				"",
			].join("\n"),
		);
		const problems = await checkButtonStyles(dir);
		for (const sel of [
			".p1 button",
			"button.p2",
			".p3 > button:hover",
			".p4 button.small",
		])
			assert.ok(
				problems.some((p) => p.includes(sel)),
				`${sel} reported: ${problems.join(" | ")}`,
			);
	}));

test("layout outside the block is fine: margin, flex, alignment on a button add no problem [FOX-84 AC7]", () =>
	onRepoCopy(async (dir) => {
		const { checkButtonStyles } = await checks();
		await appendFile(
			join(dir, APP_CSS),
			"\n.foo button { margin-left: 4px; flex: none; align-self: center; white-space: nowrap; }\n",
		);
		assert.deepEqual(await checkButtonStyles(dir), []);
	}));

// ---- AC8: only the listed variants as appearance classes ----

test("web.md lists exactly the button variants primary, danger, link, small, icon, row, plain (FOX-103) (the default has no class) [FOX-84 AC8]", async () => {
	const { buttonVariants } = await checks();
	assert.deepEqual([...(await buttonVariants(ROOT))].sort(), [
		"danger",
		"icon",
		"link",
		"plain",
		"primary",
		"row",
		"small",
	]);
});

test("every button hub/web/src makes uses only listed variants as appearance classes [FOX-84 AC8]", async () => {
	const { checkButtonClasses } = await checks();
	assert.deepEqual(await checkButtonClasses(ROOT), []);
});

test("a button with class fancy that the button block styles fails the class check, naming fancy [FOX-84 AC8]", () =>
	onRepoCopy(async (dir) => {
		const { checkButtonClasses } = await checks();
		await writeFile(
			join(dir, "hub/web/src/fancy.ts"),
			'import { el } from "./dom.ts";\nexport const fancy = () => el("button.fancy", {}, "Fancy");\n',
		);
		await intoBlock(dir, "button.fancy { background: var(--panel); }");
		const problems = await checkButtonClasses(dir);
		assert.equal(problems.length, 1, problems.join("\n"));
		assert.match(problems[0], /fancy/);
	}));

test("a button class used only for layout (no appearance rule) passes the class check [FOX-84 AC8]", () =>
	onRepoCopy(async (dir) => {
		const { checkButtonClasses, checkButtonStyles } = await checks();
		await writeFile(
			join(dir, "hub/web/src/spaced.ts"),
			'import { el } from "./dom.ts";\nexport const spaced = () => el("button.spaced", {}, "Spaced");\n',
		);
		await appendFile(
			join(dir, APP_CSS),
			"\nbutton.spaced { margin-left: 4px; justify-self: end; }\n",
		);
		assert.deepEqual(await checkButtonClasses(dir), []);
		assert.deepEqual(await checkButtonStyles(dir), []);
	}));

// ---- AC9: the docs ----

/** The lines of `md` from a heading matching `re` up to the next heading of the same or a higher level. */
function headedPart(md: string, re: RegExp): string {
	const lines = md.split("\n");
	const i = lines.findIndex((l) => /^#{2,4} /.test(l) && re.test(l));
	if (i < 0) return "";
	const level = /^#+/.exec(lines[i])?.[0].length ?? 2;
	const end = lines.findIndex(
		(l, j) =>
			j > i && /^#+ /.test(l) && (/^#+/.exec(l)?.[0].length ?? 9) <= level,
	);
	return lines.slice(i, end < 0 ? undefined : end).join("\n");
}

test("web-components.md: no button among the shadow candidates, the decision 按鈕不做 shadow with its reason, 兩段式確認按鈕 no longer depends on button [FOX-84 AC9]", async () => {
	const md = await readMd(ROOT, COMPONENTS_MD);
	const candidates = section(md, "Shadow 候選");
	assert.ok(candidates, "the Shadow 候選 section is still there");
	assert.doesNotMatch(
		candidates,
		/^### *button/im,
		"no button candidate heading",
	);
	assert.doesNotMatch(candidates, /FOX-60 F1\b/, "F1 is closed");
	assert.match(md, /按鈕不做 ?shadow/i, "the decision is written down");
	// Its reason: a shadow button cannot be the form's submitter.
	const at = md.search(/按鈕不做 ?shadow/i);
	const around = md.slice(Math.max(0, at - 200), at + 1200);
	assert.match(around, /submitter|requestSubmit/, "with its reason");
	// FOX-91 made the candidate into the listed `fox-confirm`.
	const twoStep = headedPart(md, /`fox-confirm`/);
	assert.ok(twoStep, "the 兩段式確認按鈕 entry (fox-confirm) is still there");
	assert.doesNotMatch(twoStep, /依賴 ?button/i);
});

test("web.md: a button section with the 7 variants, the busy convention (aria-busy + disabled), busyUntil, and that buttons sending a request must use it [FOX-84 AC9]", async () => {
	const md = await readMd(ROOT, WEB_MD);
	const part = headedPart(md, /按鈕|[Bb]uttons?\b/);
	assert.ok(part, "web.md has a heading for buttons");
	for (const v of ["primary", "danger", "link", "small", "icon", "row"])
		assert.match(part, new RegExp(`\\b${v}\\b`), `variant ${v} listed`);
	assert.match(part, /預設|default/i, "the default variant");
	assert.match(part, /aria-busy/, "the busy attribute");
	assert.match(part, /disabled/, "busy also disables");
	assert.match(part, /busyUntil/, "the helper");
	assert.match(
		part,
		/(請求|request)[^\n]*busyUntil|busyUntil[^\n]*(請求|request)/i,
		"buttons that send a request use busyUntil",
	);
	assert.match(part, /(必須|要|must)/i, "as a rule");
});
