/**
 * FOX-113 end to end: the often-loaded rule docs are split smaller.
 * tickets.md becomes a short index of new topic rules, web-components.md and
 * web-utils.md stop loading for hub/web/**, and what loads for
 * runner/src/runner.ts and hub/web/src/tickets.ts halved.
 */

import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { git, run } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CHECK = ".claude/scripts/check/doc-check/check.mjs";

/** The doc-check script's own parsers (plain .mjs, so typed here). */
const { frontmatter } = (await import(join(ROOT, CHECK))) as {
	frontmatter: (text: string) => Record<string, unknown> | undefined;
};

/** A rule `paths:` glob as a regex over repo-relative paths. */
function globRe(glob: string): RegExp {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*" && glob[i + 1] === "*") {
			if (glob[i + 2] === "/") {
				re += "(?:.*/)?";
				i += 2;
			} else {
				re += ".*";
				i += 1;
			}
		} else if (c === "*") re += "[^/]*";
		else if (c === "?") re += "[^/]";
		else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${re}$`);
}
const matches = (glob: string, file: string) => globRe(glob).test(file);

function pathsOf(text: string): string[] {
	const p = frontmatter(text)?.paths;
	if (Array.isArray(p)) return p;
	return typeof p === "string" && p ? [p] : [];
}

const readNow = (f: string) => readFileSync(join(ROOT, f), "utf8");

describe("FOX-113: smaller rule docs", () => {
	test("web-components.md and web-utils.md no longer load for hub/web/**: refs named by web.md, or narrower paths: [FOX-113 AC2]", () => {
		const web = readNow(".claude/rules/web.md");
		for (const name of ["web-components.md", "web-utils.md"]) {
			const rule = `.claude/rules/${name}`;
			const ref = `.claude/refs/${name}`;
			if (existsSync(join(ROOT, rule))) {
				const paths = pathsOf(readNow(rule));
				assert.ok(
					!paths.includes("hub/web/**"),
					`${rule} still has paths: hub/web/**`,
				);
				assert.ok(
					!paths.some((g) => matches(g, "hub/web/src/tickets.ts")),
					`${rule} still loads for hub/web/src/tickets.ts (${paths.join(", ")})`,
				);
			} else {
				assert.ok(
					existsSync(join(ROOT, ref)),
					`${name} is neither a rule nor a ref (${ref})`,
				);
				assert.ok(
					!pathsOf(readNow(ref)).length,
					`${ref} is a ref and has no paths:`,
				);
				assert.ok(web.includes(ref), `.claude/rules/web.md names ${ref}`);
			}
		}
	});

	test("doc-check passes on the repo [FOX-113 AC4]", async () => {
		const r = await run(process.execPath, [join(ROOT, CHECK)], {
			cwd: ROOT,
		});
		assert.equal(r.code, 0, `check.mjs failed:\n${r.stdout}${r.stderr}`);
	});

	test("--moved-from REV also checks the sentences of REV's .claude/ docs (frontmatter left out): a rule sentence dropped in a split is listed, one moved to another rule is not [FOX-113 AC1]", async () => {
		const repo = mkdtempSync(join(tmpdir(), "fox-rule-split-"));
		try {
			const put = (f: string, text: string) => {
				mkdirSync(dirname(join(repo, f)), { recursive: true });
				writeFileSync(join(repo, f), text);
			};
			git(repo, "init", "-q");
			git(repo, "config", "user.email", "t@example.com");
			git(repo, "config", "user.name", "t");
			put("AGENTS.md", "# demo\n\nOverview.\n");
			put(
				".claude/rules/big.md",
				'---\npaths:\n  - "src/**"\n---\n\n# Big\n\n- Alpha rule. It stays.\n- Beta rule is moved.\n- Gamma rule gets lost.\n',
			);
			git(repo, "add", ".");
			git(repo, "commit", "-qm", "old");
			const rev = git(repo, "rev-parse", "HEAD");
			put(
				".claude/rules/big.md",
				'---\npaths:\n  - "src/a/**"\n---\n\n# Big\n\n- Alpha rule. It stays.\n',
			);
			put(
				".claude/rules/beta.md",
				'---\npaths:\n  - "src/b/**"\n---\n\n- Beta rule is moved.\n',
			);
			git(repo, "add", ".");
			const lost = await run(
				process.execPath,
				[join(ROOT, CHECK), "--moved-from", rev],
				{ cwd: repo },
			);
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
			git(repo, "add", ".");
			const ok = await run(
				process.execPath,
				[join(ROOT, CHECK), "--moved-from", rev],
				{ cwd: repo },
			);
			assert.equal(ok.code, 0, ok.stdout + ok.stderr);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
});
