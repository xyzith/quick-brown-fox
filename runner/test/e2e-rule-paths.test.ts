/**
 * FOX-127 end to end: a rule's `paths:` lists only files that are in the repo,
 * and the doc check (.claude/scripts/check/doc-check/check.mjs) fails on an
 * entry without `*` that is not a repo file; entries with `*` are not checked.
 * AC1 and AC4 look at this repo; AC2 and AC3 run the check on temp git repos.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { git, gitRepo, run } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CHECK = ".claude/scripts/check/doc-check/check.mjs";

/** The doc-check script's own frontmatter parser (plain .mjs, so typed here). */
const { frontmatter } = (await import(join(ROOT, CHECK))) as {
	frontmatter: (text: string) => Record<string, unknown> | undefined;
};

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
	test("every paths: entry without * in .claude/rules/*.md is a tracked repo file; rho.ts and rho-status.ts are gone [FOX-127 AC1]", () => {
		const tracked = new Set(git(ROOT, "ls-files").split("\n"));
		const rules = git(ROOT, "ls-files", ".claude/rules")
			.split("\n")
			.filter((f) => /^\.claude\/rules\/[^/]+\.md$/.test(f));
		assert.ok(rules.length > 0, "no rules found");
		const missing: string[] = [];
		const named = new Map<string, string[]>();
		for (const f of rules) {
			const fm = frontmatter(readFileSync(join(ROOT, f), "utf8"));
			const paths = fm?.paths;
			assert.ok(Array.isArray(paths), `${f}: paths: is not a list`);
			for (const p of paths as string[]) {
				named.set(p, [...(named.get(p) ?? []), f]);
				if (!p.includes("*") && !tracked.has(p)) missing.push(`${f}: ${p}`);
			}
		}
		for (const gone of ["runner/src/rho.ts", "hub/web/src/rho-status.ts"])
			assert.equal(
				named.get(gone),
				undefined,
				`${gone} is still in paths: of ${named.get(gone)?.join(", ")}`,
			);
		assert.deepEqual(missing, [], "paths: entries that are not repo files");
	});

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

	test("doc-check passes on this repo [FOX-127 AC4]", async () => {
		const r = await check(ROOT);
		assert.equal(
			r.code,
			0,
			`doc-check failed (${r.code}):\n${r.stdout}${r.stderr}`,
		);
	});
});
