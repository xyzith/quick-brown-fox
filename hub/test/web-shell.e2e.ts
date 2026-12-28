/**
 * FOX-29: app.ts is only the page shell (connection, tabs, status line);
 * the chat lives in <fox-chat> and the question cards in <fox-ask-card>.
 * FOX-26: the 工單 tab is five elements, and the DOM shim is gone. Runs
 * only in .fox/test-e2e (FOX-67: a *.e2e.ts, not a hub unit test).
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
	cp,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	ASSETS,
	colorLiterals,
	colorProblems,
	cssBlocks,
	cssFiles,
} from "./css-colors.ts";

const src = (f: string) =>
	readFile(new URL(`../web/src/${f}`, import.meta.url), "utf8");

test("hub/web/src/app.ts is at most 300 lines [FOX-29 AC5]", async () => {
	const app = await src("app.ts");
	const lines = app.split("\n").length - (app.endsWith("\n") ? 1 : 0);
	assert.ok(lines <= 300, `app.ts has ${lines} lines`);
	// The chat is not built there any more.
	assert.doesNotMatch(app, /new Composer|Transcript|session\.send/);
	assert.match(app, /el\("fox-chat"\)/);
});

test("fox-chat and fox-ask-card are custom elements, one per file, defined at the end (#29)", async () => {
	for (const [f, tag] of [
		["chat.ts", "fox-chat"],
		["ask-card.ts", "fox-ask-card"],
	]) {
		const s = await src(f);
		assert.match(s, new RegExp(`customElements\\.define\\("${tag}", `), f);
		assert.match(s, new RegExp(`"${tag}": `), `${f}: HTMLElementTagNameMap`);
		assert.doesNotMatch(s, /innerHTML|outerHTML|insertAdjacentHTML/, f);
	}
});

test("the 工單 tab is fox-tickets, fox-ticket-list, fox-ticket-detail, fox-ticket-form and fox-ticket-new, one per file (#26)", async () => {
	for (const [f, tag] of [
		["tickets.ts", "fox-tickets"],
		["ticket-list.ts", "fox-ticket-list"],
		["ticket-detail.ts", "fox-ticket-detail"],
		["ticket-form.ts", "fox-ticket-form"],
		["ticket-new.ts", "fox-ticket-new"],
	]) {
		const s = await src(f);
		assert.match(s, new RegExp(`customElements\\.define\\("${tag}", `), f);
		assert.match(s, new RegExp(`"${tag}": `), `${f}: HTMLElementTagNameMap`);
		assert.doesNotMatch(s, /innerHTML|outerHTML|insertAdjacentHTML/, f);
	}
	assert.match(await src("app.ts"), /el\("fox-tickets"\)/);
	// No more 「編輯中不重抓」: every hint reloads.
	assert.doesNotMatch(await src("tickets.ts"), /m === "edit" && [^\n]*return/);
});

test("the DOM shim is gone: runner/test/fixtures/dom-shim.ts does not exist and no test imports it [FOX-26 AC5]", async () => {
	const root = new URL("../../", import.meta.url);
	assert.equal(
		existsSync(new URL("runner/test/fixtures/dom-shim.ts", root)),
		false,
	);
	const users: string[] = [];
	for (const dir of ["runner/test", "hub/test", "shared/test"])
		for (const f of await readdir(new URL(`${dir}/`, root), {
			recursive: true,
		})) {
			if (!/\.(ts|mjs|js)$/.test(f)) continue;
			const text = await readFile(new URL(`${dir}/${f}`, root), "utf8");
			if (/from\s+["'][^"']*dom-shim/.test(text)) users.push(`${dir}/${f}`);
		}
	assert.deepEqual(users, []);
});

test("app.css: no color literal outside :root, every :root base color is oklch() [FOX-28 AC2]", async () => {
	const css = await readFile(new URL("app.css", ASSETS), "utf8");
	assert.doesNotMatch(css, /prefers-color-scheme/);
	const roots = cssBlocks(css).filter((b) => b.selector === ":root");
	assert.equal(roots.length, 1, "one :root block");
	const root = roots[0].body;
	assert.match(root, /color-scheme:\s*dark\s*;/);
	assert.deepEqual(
		(await colorProblems(ASSETS)).filter((p) => p.startsWith("app.css: ")),
		[],
		"color literals outside :root",
	);

	assert.deepEqual(colorLiterals(root), [], ":root uses oklch only");
	const vars = [...root.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)];
	assert.ok(vars.length >= 10, "theme and signal variables");
	for (const [, name, value] of vars) {
		const v = value.trim();
		if (/var\(--/.test(v))
			assert.match(v, /^(oklch\(from var\(--|color-mix\(in oklch,)/, name);
		else assert.match(v, /^oklch\([^()]*\)$/, `${name} is a base color`);
	}
	for (const name of [
		"--bg",
		"--panel",
		"--text",
		"--muted",
		"--line",
		"--accent",
		"--user",
		"--code",
		"--good",
		"--bad",
	])
		assert.ok(
			vars.some(([, n]) => n === name),
			`${name} defined in :root`,
		);
	// Signal colors do not lean on theme colors.
	for (const [, name, value] of vars)
		if (/^--(good|bad|on-signal)$/.test(name))
			assert.doesNotMatch(value, /var\(/, name);
});

test("every css file under hub/web/assets, not only app.css, is checked: a color literal outside :root in any of them fails, naming the file [FOX-57 AC6]", async () => {
	const files = await cssFiles(ASSETS);
	assert.ok(files.includes("app.css"), files.join());
	assert.ok(files.includes("multi-select.css"), files.join());
	assert.deepEqual(await colorProblems(ASSETS), []);
	const dir = await mkdtemp(join(tmpdir(), "fox-css-colors-"));
	try {
		await cp(ASSETS, dir, { recursive: true });
		const ms = join(dir, "multi-select.css");
		await writeFile(
			ms,
			`${await readFile(ms, "utf8")}\n.ms-x { color: #ff0000; }\n`,
		);
		await writeFile(
			join(dir, "other.css"),
			":root { --x: oklch(0.5 0.1 20); }\n.a { border-color: rgb(1 2 3); background: oklch(0.5 0.1 20); }\n",
		);
		assert.deepEqual(await colorProblems(dir), [
			"multi-select.css: .ms-x: #ff0000",
			"other.css: .a: rgb(1 2 3)",
			"other.css: .a: oklch(0.5 0.1 20)",
		]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
