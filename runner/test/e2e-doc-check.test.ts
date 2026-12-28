/**
 * FOX-58 end to end: where the repo's AI docs live, checked by
 * .claude/scripts/check/doc-check/check.mjs (no LLM judgement). AC1–AC5
 * run the check on temp git repos, AC7 on this repo.
 */

import assert from "node:assert/strict";
import {
	copyFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { git, run } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CHECK = ".claude/scripts/check/doc-check/check.mjs";

/** Runs this repo's check script with `cwd` as the repo to check. */
const check = (cwd: string, ...args: string[]) =>
	run(process.execPath, [join(ROOT, CHECK), ...args], { cwd });

async function put(repo: string, file: string, text: string) {
	await mkdir(dirname(join(repo, file)), { recursive: true });
	await writeFile(join(repo, file), text);
}

/** A small repo laid out by the rules: passes the check. */
const VALID: Record<string, string> = {
	"AGENTS.md":
		"# demo\n\nOverview paragraph. It says what the repo is.\n\n## 索引\n\n- Notes: `.claude/refs/notes.md`.\n- Deploy: `.claude/skills/deploy/SKILL.md`.\n",
	".claude/rules/web.md":
		'---\npaths:\n  - "web/**"\n---\n\n# Web\n\n- Build DOM with el().\n',
	".claude/skills/deploy/SKILL.md":
		"---\nname: deploy\ndescription: Deploy the demo hub to its host.\n---\n\n1. Run deploy.sh.\n",
	".claude/skills/deploy/notes.md": "An attachment the skill reads.\n",
	".claude/refs/notes.md": "# Notes\n\nWhy things are so.\n",
	"src/a.ts": "export const a = 1;\n",
};

async function validRepo(): Promise<string> {
	const repo = await mkdtemp(join(tmpdir(), "fox-doc-check-"));
	for (const [f, text] of Object.entries(VALID)) await put(repo, f, text);
	git(repo, "init", "-q");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "init");
	return repo;
}

/** Each case gets its own fresh valid repo. */
async function withRepo(f: (repo: string) => Promise<void>) {
	const repo = await validRepo();
	try {
		await f(repo);
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
}

async function expectFail(repo: string, ...needles: (string | RegExp)[]) {
	const r = await check(repo);
	assert.equal(r.code, 1, `exit 1 expected:\n${r.stdout}${r.stderr}`);
	for (const n of needles)
		if (typeof n === "string")
			assert.ok(r.stdout.includes(n), `${n} in:\n${r.stdout}`);
		else assert.match(r.stdout, n);
	return r.stdout;
}

async function expectPass(repo: string, ...args: string[]) {
	const r = await check(repo, ...args);
	assert.equal(r.code, 0, `exit 0 expected:\n${r.stdout}${r.stderr}`);
}

describe("doc check (#58)", () => {
	test("a tracked .md outside AGENTS.md, .claude/rules, .claude/skills/<name>/ and .claude/refs fails the check (and npm test) with its path and reason; removed, it passes [FOX-58 AC1]", () =>
		withRepo(async (repo) => {
			await expectPass(repo);
			await mkdir(join(repo, dirname(CHECK)), { recursive: true });
			await copyFile(join(ROOT, CHECK), join(repo, CHECK));
			await copyFile(join(ROOT, "package.json"), join(repo, "package.json"));
			for (const stray of [
				"docs/plan.md",
				"hub/CLAUDE.md",
				".claude/notes.md",
				".claude/scripts/check/x/README.md",
				".claude/skills/README.md",
				".claude/Rules/upper.md",
			]) {
				await put(repo, stray, "# stray\n");
				git(repo, "add", stray);
				const out = await expectFail(repo, stray);
				const line = out.split("\n").find((l) => l.includes(stray)) ?? "";
				assert.match(
					line,
					/不能放在這裡|只能放在/,
					`a reason for ${stray}: ${line}`,
				);
				if (stray === "docs/plan.md") {
					// npm test runs the check first (the repo's own package.json).
					const npm = await run("npm", ["test", "--silent"], { cwd: repo });
					assert.notEqual(npm.code, 0, "npm test fails");
					assert.ok(npm.stdout.includes(stray), `npm test names ${stray}`);
				}
				git(repo, "rm", "-qf", stray);
				// Not tracked: not in the repo yet, so not checked for where it is.
				await put(repo, stray, "# scratch\n");
				await expectPass(repo);
				await rm(join(repo, stray));
				await expectPass(repo);
			}
		}));

	test("a rule without paths: frontmatter, or with an empty paths:, fails naming the file [FOX-58 AC2]", () =>
		withRepo(async (repo) => {
			const cases: Record<string, string> = {
				".claude/rules/none.md": "# No frontmatter\n\n- a rule\n",
				".claude/rules/other-key.md": "---\ndescription: x\n---\n\n- a rule\n",
				".claude/rules/empty.md": "---\npaths:\n---\n\n- a rule\n",
				".claude/rules/empty-list.md": "---\npaths: []\n---\n\n- a rule\n",
				".claude/rules/null.md": "---\npaths: ~\n---\n\n- a rule\n",
				".claude/rules/upper-null.md": "---\npaths: NULL\n---\n\n- a rule\n",
				".claude/rules/empty-map.md": "---\npaths: {}\n---\n\n- a rule\n",
				".claude/rules/comment.md": "---\npaths: # todo\n---\n\n- a rule\n",
				".claude/rules/commented-list.md":
					'---\npaths:\n  # - "src/**"\n---\n\n- a rule\n',
				".claude/rules/empty-list-comment.md":
					"---\npaths: []  # none\n---\n\n- a rule\n",
			};
			for (const [f, text] of Object.entries(cases)) {
				await put(repo, f, text);
				await expectFail(repo, new RegExp(`${f.replace(/\./g, "\\.")}.*paths`));
				await rm(join(repo, f));
			}
			// Inline forms are fine.
			await put(
				repo,
				".claude/rules/inline.md",
				'---\npaths: ["src/**"]\n---\n\nx\n',
			);
			await put(
				repo,
				".claude/rules/scalar.md",
				"---\npaths: src/**\n---\n\nx\n",
			);
			// A flow list over several lines is fine.
			await put(
				repo,
				".claude/rules/flow.md",
				'---\npaths: [\n  "a/**",\n  "b/**"\n]\n---\n\nx\n',
			);
			// Comments next to real paths are fine.
			await put(
				repo,
				".claude/rules/commented.md",
				'---\n# scope\npaths:\n  - "src/**" # the code\n---\n\nx\n',
			);
			// A byte order mark in front, or a blank after the opening ---, is fine too.
			await put(
				repo,
				".claude/rules/blank.md",
				'--- \npaths: ["src/**"]\n---\n\nx\n',
			);
			await put(
				repo,
				".claude/rules/bom.md",
				'\uFEFF---\npaths:\n- "src/**"\n---\n\nx\n',
			);
			await expectPass(repo);
		}));

	test("a SKILL.md without name or description, or a description over 200 characters, fails naming the skill and why [FOX-58 AC3]", () =>
		withRepo(async (repo) => {
			const skill = (fm: string) => `---\n${fm}\n---\n\nSteps.\n`;
			const cases: [string, string, RegExp][] = [
				["no-name", skill("description: does x"), /no-name.*name/],
				["no-desc", skill("name: no-desc"), /no-desc.*description/],
				[
					"empty-desc",
					skill("name: empty-desc\ndescription:"),
					/empty-desc.*description/,
				],
				[
					"no-frontmatter",
					"Steps only.\n",
					/no-frontmatter.*(name|frontmatter)/,
				],
				[
					"long",
					skill(`name: long\ndescription: ${"說".repeat(201)}`),
					/long.*description.*20[01]/,
				],
				[
					"long-folded",
					skill(
						`name: long-folded\ndescription: >\n  ${"a".repeat(150)}\n  ${"b".repeat(60)}`,
					),
					/long-folded.*description/,
				],
			];
			for (const [name, text, re] of cases) {
				const f = `.claude/skills/${name}/SKILL.md`;
				await put(repo, f, text);
				await expectFail(repo, re);
				await rm(join(repo, ".claude/skills", name), { recursive: true });
			}
			// A skill folder without SKILL.md is not a skill.
			await put(repo, ".claude/skills/bare/run.sh", "echo\n");
			await expectFail(repo, /bare.*SKILL\.md/);
			await rm(join(repo, ".claude/skills/bare"), { recursive: true });
			// A block scalar with an indentation indicator: its text only.
			await put(
				repo,
				".claude/skills/indent/SKILL.md",
				skill(`name: indent\ndescription: >2\n  ${"a".repeat(199)}`),
			);
			await expectPass(repo);
			// Exactly 200 characters (CJK counts one each), quoted: fine.
			await put(
				repo,
				".claude/skills/ok/SKILL.md",
				skill(`name: ok\ndescription: "${"說".repeat(200)}"`),
			);
			await expectPass(repo);
		}));

	test("a ref no AGENTS.md, rule or skill names by path, or a .claude/ path those docs name that does not exist, fails naming it [FOX-58 AC4]", () =>
		withRepo(async (repo) => {
			await put(repo, ".claude/refs/orphan.md", "# Orphan\n");
			await expectFail(repo, /\.claude\/refs\/orphan\.md.*(沒有|未)/);
			// Named as ./.claude/… counts like .claude/….
			await put(repo, ".claude/refs/dot.md", "# Dot\n");
			await put(
				repo,
				"AGENTS.md",
				`${VALID["AGENTS.md"]}- Dot: \`./.claude/refs/dot.md\`.\n`,
			);
			await expectFail(repo, ".claude/refs/orphan.md");
			assert.ok(!(await check(repo)).stdout.includes("dot.md"));
			// A non-ASCII file name is a path like any other.
			await put(repo, ".claude/refs/歷史.md", "# 歷史\n");
			await put(
				repo,
				"AGENTS.md",
				`${VALID["AGENTS.md"]}- Dot: \`./.claude/refs/dot.md\`.\n- 歷史：\`.claude/refs/歷史.md\`、\`.claude/rules/不存在.md\`。\n`,
			);
			const cjk = await expectFail(
				repo,
				/AGENTS\.md.*\.claude\/rules\/不存在\.md/,
			);
			assert.ok(!cjk.includes(".claude/refs/歷史.md:"), cjk);
			await put(
				repo,
				"AGENTS.md",
				`${VALID["AGENTS.md"]}- Dot: \`./.claude/refs/dot.md\`.\n- 歷史：\`.claude/refs/歷史.md\`。\n`,
			);
			// Another ref naming it does not count.
			await put(
				repo,
				".claude/refs/notes.md",
				"# Notes\n\nSee `.claude/refs/orphan.md`.\n",
			);
			await expectFail(repo, ".claude/refs/orphan.md");
			// A rule naming it does.
			await put(
				repo,
				".claude/rules/web.md",
				'---\npaths:\n  - "web/**"\n---\n\nHistory: `.claude/refs/orphan.md`.\n',
			);
			await expectPass(repo);
			// A path that does not exist, in AGENTS.md, a rule, a skill.
			for (const [f, missing] of [
				["AGENTS.md", ".claude/rules/gone.md"],
				[".claude/rules/web.md", ".claude/refs/nope.md"],
				[
					".claude/skills/deploy/SKILL.md",
					".claude/scripts/check/none/run.mjs",
				],
			]) {
				const before = await readFile(join(repo, f), "utf8");
				await writeFile(join(repo, f), `${before}\nSee \`${missing}\`.\n`);
				await expectFail(
					repo,
					new RegExp(
						`${f.replace(/\./g, "\\.")}.*${missing.replace(/\./g, "\\.")}`,
					),
				);
				await writeFile(join(repo, f), before);
			}
			// Paths outside the repo and placeholders are not checked.
			await put(
				repo,
				".claude/refs/notes.md",
				"# Notes\n\n`~/.claude/projects` and `.claude/skills/<名稱>/SKILL.md`, `.claude/scripts/<類別>/`.\n",
			);
			await expectPass(repo);
			// Punctuation, an anchor, bold or prose right after a path end it;
			// an ignored local file cannot be checked, so it is not reported.
			await writeFile(
				join(repo, ".gitignore"),
				".claude/settings.local.json\n",
			);
			await put(repo, ".claude/refs/v1.2設計.md", "# 設計\n");
			await put(
				repo,
				".claude/rules/web.md",
				'---\npaths:\n  - "web/**"\n---\n\nSee .claude/refs/notes.md: why. 見 .claude/refs/notes.md的說明。 .claude/refs/v1.2設計.md [a](.claude/refs/notes.md#x) **.claude/refs/dot.md** and .claude/settings.local.json! History: `.claude/refs/orphan.md`.\n',
			);
			await expectPass(repo);
		}));

	test("--moved-from REV lists every AGENTS.md paragraph of REV found neither in AGENTS.md nor in .claude/ docs now, and exits 1 [FOX-58 AC5]", () =>
		withRepo(async (repo) => {
			const old = [
				"# demo",
				"",
				"Overview paragraph. It says what the repo is.",
				"",
				"## Tools",
				"",
				"- Run `tools/lint.mjs` before a commit. It exits 1 on a problem.",
				"- Deploy steps are long. Keep them in order.",
				"- A paragraph that will be lost entirely.",
				"",
				"Two sentences here. The second one gets dropped.",
				"",
			].join("\n");
			await put(repo, "AGENTS.md", old);
			await put(repo, "tools/lint.mjs", "process.exit(0);\n");
			// A changed file whose name starts with R, next to the rename.
			await put(repo, "Rakefile", "task :a\n");
			git(repo, "add", ".");
			git(repo, "commit", "-qm", "old");
			const rev = git(repo, "rev-parse", "HEAD");
			// Move: a skill takes the deploy steps as numbered steps, the tool
			// moves (its path updated in the text), the rest stays or is lost.
			await mkdir(join(repo, ".claude/scripts/check/lint"), {
				recursive: true,
			});
			git(repo, "mv", "tools/lint.mjs", ".claude/scripts/check/lint/lint.mjs");
			await put(repo, "Rakefile", "task :b\n");
			await put(
				repo,
				"AGENTS.md",
				"# demo\n\nOverview paragraph. It says what the repo is.\n\n## Tools\n\n- Run `.claude/scripts/check/lint/lint.mjs` before a commit.\n  It exits 1 on a problem.\n\nTwo sentences here.\n\n- Notes: `.claude/refs/notes.md`.\n- Deploy: `.claude/skills/deploy/SKILL.md`.\n",
			);
			await put(
				repo,
				".claude/skills/deploy/SKILL.md",
				"---\nname: deploy\ndescription: Deploy the demo hub to its host.\n---\n\n1. Run deploy.sh.\n2. Deploy steps are long.\n3. Keep them in order.\n",
			);
			const r = await check(repo, "--moved-from", rev);
			assert.equal(r.code, 1, r.stdout + r.stderr);
			assert.match(r.stdout, /A paragraph that will be lost entirely\./);
			assert.match(r.stdout, /The second one gets dropped\./);
			for (const kept of [
				"Overview paragraph",
				"Deploy steps",
				"Keep them",
				"lint.mjs",
				"It exits 1",
			])
				assert.ok(
					!r.stdout.includes(kept),
					`${kept} is not missing:\n${r.stdout}`,
				);
			// Without the option the move is not checked.
			await expectPass(repo);
			// Put the lost text back in a ref: nothing missing.
			await put(
				repo,
				".claude/refs/notes.md",
				"# Notes\n\nWhy things are so.\n\nA paragraph that will be lost entirely. The second one gets dropped.\n",
			);
			await expectPass(repo, "--moved-from", rev);
		}));
});

describe("this repo after the move (#58)", () => {
	test("the doc check passes and is the first step of npm test; no test reads a section moved out of the root AGENTS.md [FOX-58 AC7]", async () => {
		const root = ROOT;
		const r = await check(root);
		assert.equal(r.code, 0, r.stdout + r.stderr);
		const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
		assert.ok(
			(pkg.scripts.test as string).startsWith(`node ${CHECK} &&`),
			pkg.scripts.test,
		);
		// Every test file that opens the root AGENTS.md.
		const readers: string[] = [];
		for (const d of ["hub/test", "runner/test", "shared/test"])
			for (const f of await readdir(join(root, d), { recursive: true })) {
				if (!/\.(ts|mjs)$/.test(f)) continue;
				const src = await readFile(join(root, d, f), "utf8");
				if (
					/\.\.\/\.\.\/AGENTS\.md|ROOT, "AGENTS\.md"|read\("AGENTS\.md"\)/.test(
						src,
					)
				)
					readers.push(`${d}/${f}`);
			}
		// Only the tests of rules that are in AGENTS.md on purpose (FOX-67, FOX-83).
		assert.deepEqual(readers.sort(), [
			"runner/test/e2e-main/ticket-tags.ts",
			"runner/test/e2e-web-guidance.test.ts",
		]);
	});
});
