/**
 * FOX-281: the public repo starts from one commit. The test files that used to
 * read old commits run in such a repo: all of their tests pass and none is
 * skipped for want of history.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { singleCommitCheckout } from "./fixtures/public.ts";
import { childTestEnv, git, run } from "./fixtures/util.ts";

let tmp: string;
let repo: string;
before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "public-one-commit-"));
	repo = singleCommitCheckout(join(tmp, "repo"));
});
after(() => rm(tmp, { recursive: true, force: true }));

for (const name of ["doc-check", "rule-split", "shell-tidy", "test-files"])
	test(`e2e-${name}.test.ts passes in a repo with one single commit, nothing skipped [FOX-281 AC7]`, async () => {
		const file = `test/e2e-${name}.test.ts`;
		assert.ok(existsSync(join(repo, "runner", file)), file);
		assert.equal(git(repo, "rev-list", "--all", "--count"), "1");
		const r = await run(
			process.execPath,
			["--import", "tsx", "--test", "--test-reporter=tap", file],
			{ cwd: join(repo, "runner"), env: childTestEnv() },
		);
		const bad = r.stdout
			.split("\n")
			.filter((l) => /^\s*not ok |^\s*ok .*# SKIP/.test(l))
			.map((l) => l.trim().slice(0, 200))
			.join("\n");
		assert.equal(bad, "", "failed or skipped there");
		assert.equal(r.code, 0, `${r.stdout.slice(-3000)}${r.stderr}`);
		assert.match(r.stdout, /^# pass [1-9]/m);
	});
