/**
 * FOX-84: button styles live in one block of app.css, and buttons use only
 * the variants web.md lists. Static checks over a repo root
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
import { checkButtonClasses, checkButtonStyles } from "./web-rules.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const APP_CSS = "hub/web/assets/app.css";
const BLOCK_START = "/* === 按鈕 === */";
const BLOCK_END = "/* === 按鈕 end === */";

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
	assert.deepEqual(await checkButtonStyles(ROOT), []);
});

test("a rule outside the button block that pads a button fails the style check, naming its selector [FOX-84 AC7]", () =>
	onRepoCopy(async (dir) => {
		await appendFile(join(dir, APP_CSS), "\n.foo button { padding: 3px; }\n");
		const problems = await checkButtonStyles(dir);
		assert.equal(problems.length, 1, problems.join("\n"));
		assert.match(problems[0], /\.foo button/);
	}));

test("a rule outside the button block that colours .section-head button fails the style check, naming its selector [FOX-84 AC7]", () =>
	onRepoCopy(async (dir) => {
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
		await appendFile(
			join(dir, APP_CSS),
			"\n.foo button { margin-left: 4px; flex: none; align-self: center; white-space: nowrap; }\n",
		);
		assert.deepEqual(await checkButtonStyles(dir), []);
	}));

test("every button hub/web/src makes uses only listed variants as appearance classes [FOX-84 AC8]", async () => {
	assert.deepEqual(await checkButtonClasses(ROOT), []);
});

test("a button with class fancy that the button block styles fails the class check, naming fancy [FOX-84 AC8]", () =>
	onRepoCopy(async (dir) => {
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
