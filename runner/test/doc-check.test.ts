/** The doc check (.claude/scripts/check/doc-check/check.mjs) on a temp git repo. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { git, gitRepo, run } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CHECK = ".claude/scripts/check/doc-check/check.mjs";

test("--moved-from REV also checks the sentences of REV's .claude/ docs (frontmatter left out): a rule sentence dropped in a split is listed, one moved to another rule is not", async () => {
	const repo = mkdtempSync(join(tmpdir(), "fox-doc-check-"));
	try {
		const put = (f: string, text: string) => writeFileSync(join(repo, f), text);
		gitRepo(repo, {
			"AGENTS.md": "# demo\n\nOverview.\n",
			".claude/rules/big.md":
				'---\npaths:\n  - "src/**"\n---\n\n# Big\n\n- Alpha rule. It stays.\n- Beta rule is moved.\n- Gamma rule gets lost.\n',
		});
		const rev = git(repo, "rev-parse", "HEAD");
		/** Stages everything and runs the check against `rev`. */
		const check = () => {
			git(repo, "add", ".");
			return run(process.execPath, [join(ROOT, CHECK), "--moved-from", rev], {
				cwd: repo,
			});
		};
		put(
			".claude/rules/big.md",
			'---\npaths:\n  - "src/a/**"\n---\n\n# Big\n\n- Alpha rule. It stays.\n',
		);
		put(
			".claude/rules/beta.md",
			'---\npaths:\n  - "src/b/**"\n---\n\n- Beta rule is moved.\n',
		);
		const lost = await check();
		assert.equal(lost.code, 1, lost.stdout + lost.stderr);
		assert.match(
			lost.stdout,
			/\.claude\/rules\/big\.md@.*Gamma rule gets lost\./,
		);
		for (const kept of ["Alpha", "Beta", "It stays", "paths", "src/**"])
			assert.ok(
				!lost.stdout.includes(kept),
				`${kept} is not missing:\n${lost.stdout}`,
			);
		put(
			".claude/rules/beta.md",
			'---\npaths:\n  - "src/b/**"\n---\n\n- Beta rule is moved.\n- Gamma rule gets lost.\n',
		);
		const ok = await check();
		assert.equal(ok.code, 0, ok.stdout + ok.stderr);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
