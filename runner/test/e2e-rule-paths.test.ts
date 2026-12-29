/**
 * FOX-127 end to end: the doc check (.claude/scripts/check/doc-check/check.mjs)
 * fails on a rule's `paths:` entry without `*` that is not a repo file;
 * entries with `*` are not checked. Run on temp git repos.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { gitRepo, run } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CHECK = ".claude/scripts/check/doc-check/check.mjs";

const temps: string[] = [];
after(() => {
	for (const d of temps) rmSync(d, { recursive: true, force: true });
});

/** A temp git repo with `files` committed; returns its path. */
function tempRepo(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "fox-rule-paths-"));
	temps.push(dir);
	return gitRepo(dir, files);
}

const check = (repo: string) =>
	run(process.execPath, [join(ROOT, CHECK), "--repo", repo], { cwd: repo });

/** A rule doc whose frontmatter lists `paths`. */
const rule = (paths: string[]) =>
	`---\npaths:\n${paths.map((p) => `  - "${p}"`).join("\n")}\n---\n\n# Rule\n\nSome rule.\n`;

describe("FOX-127 rule paths: list only repo files", () => {
	test("doc-check fails on a rule whose paths: lists a missing file, naming the rule and the path [FOX-127 AC2]", async () => {
		const repo = tempRepo({
			"AGENTS.md": "# Repo\n",
			"src/a.ts": "export {};\n",
			".claude/rules/topic.md": rule(["src/a.ts", "src/gone.ts", "src/**"]),
		});
		const r = await check(repo);
		assert.notEqual(r.code, 0, `doc-check passed:\n${r.stdout}${r.stderr}`);
		const lines = r.stdout.split("\n");
		assert.ok(
			lines.some(
				(l) =>
					l.startsWith(".claude/rules/topic.md:") && l.includes("src/gone.ts"),
			),
			`no line names .claude/rules/topic.md and src/gone.ts:\n${r.stdout}`,
		);
		assert.ok(
			!lines.some((l) => l.includes("src/a.ts") || l.includes("src/**")),
			`an existing file or a glob was reported:\n${r.stdout}`,
		);
	});

	test("doc-check does not complain about paths: with only existing files and * globs [FOX-127 AC3]", async () => {
		const repo = tempRepo({
			"AGENTS.md": "# Repo\n",
			"src/a.ts": "export {};\n",
			"web/b.css": "a {}\n",
			".claude/rules/topic.md": rule([
				"src/a.ts",
				"web/b.css",
				"src/**/*.ts",
				"nowhere/**",
				"*.nothing",
			]),
		});
		const r = await check(repo);
		assert.equal(
			r.code,
			0,
			`doc-check failed (${r.code}):\n${r.stdout}${r.stderr}`,
		);
		assert.ok(
			!r.stdout
				.split("\n")
				.some((l) => l.startsWith(".claude/rules/topic.md:")),
			`a line about the rule:\n${r.stdout}`,
		);
	});
});
