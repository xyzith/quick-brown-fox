/**
 * FOX-278 end to end: the script the Claude cloud session runs
 * (`.claude/scripts/cloud/daily-test/run.sh <repo> <commit> <branch>`), beside a
 * shallow clone of a bare origin with fake `.fox/` scripts and a stub `npx`.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { childTestEnv, git, gitRepo, run } from "./fixtures/util.ts";

const SCRIPT = fileURLToPath(
	new URL("../../.claude/scripts/cloud/daily-test/run.sh", import.meta.url),
);
const BRANCH = "claude/daily-made-up-1";
const COMMITS = 70;
/** The commit asked for is this many behind the newest, outside the clone's depth. */
const BEHIND = 10;
const LINES = 20_000;

const tmp = mkdtempSync(join(tmpdir(), "fox-e2e-daily-cloud-script-"));
after(() => rm(tmp, { recursive: true, force: true }));

/** A suite that says what it sees, prints a lot, then fails with `code`. */
const suite = (kind: string, code: number) => `#!/usr/bin/env bash
echo "${kind} starts"
echo "head=$(git rev-parse HEAD) commits=$(git rev-list --count HEAD) user=[$USER]"
echo "setup=$(cat setup.done) npx=$(wc -l < "$NPX_LOG")"
echo "${kind} on stderr" >&2
seq 1 ${LINES}
echo "${kind} ends"
exit ${code}
`;

/** Runs the script in a depth-5 clone of a new origin, without USER. */
async function cloudRun(name: string, setup: string) {
	const dir = join(tmp, name);
	const seed = gitRepo(join(dir, "seed"), {
		"runner/package.json": "{}\n",
		".fox/worktree-setup": `#!/usr/bin/env bash\n${setup}\n`,
		".fox/test-unit": suite("unit", 3),
		".fox/test-e2e": suite("e2e", 7),
	});
	for (let i = 2; i <= COMMITS; i++)
		git(seed, "commit", "-q", "--allow-empty", "-m", `c${i}`);
	const commit = git(seed, "rev-parse", `HEAD~${BEHIND}`);
	const origin = join(dir, "origin.git");
	execFileSync("git", ["clone", "-q", "--bare", seed, origin]);
	const clone = join(dir, "clone");
	execFileSync("git", [
		"clone",
		"-q",
		"--depth",
		"5",
		`file://${origin}`,
		clone,
	]);
	assert.equal(git(clone, "rev-list", "--count", "HEAD"), "5", "shallow");

	const bin = join(dir, "bin");
	const home = join(dir, "home");
	for (const d of [bin, home]) mkdirSync(d);
	const npxLog = join(dir, "npx.log");
	writeFileSync(
		join(bin, "npx"),
		'#!/usr/bin/env bash\necho "$PWD: $*" >> "$NPX_LOG"\n',
		{ mode: 0o755 },
	);
	writeFileSync(
		join(home, ".gitconfig"),
		"[user]\n\tname = t\n\temail = t@example.invalid\n",
	);
	const env = childTestEnv({
		HOME: home,
		PATH: `${bin}:${process.env.PATH}`,
		NPX_LOG: npxLog,
	});
	delete env.USER;
	delete env.LOGNAME;
	const refs = () => git(origin, "for-each-ref").split("\n");
	const was = refs();
	const r = await run("bash", [SCRIPT, "clone", commit, BRANCH], {
		cwd: dir,
		env,
	});
	const said = `exit ${r.code}\n${(r.stdout + r.stderr).slice(-3000)}`;
	const added = refs().filter((l) => !was.includes(l));
	assert.deepEqual(
		added.map((l) => l.split("\t")[1]),
		[`refs/heads/${BRANCH}`],
		`one new branch on origin; the script: ${said}`,
	);
	assert.equal(refs().length, was.length + 1, "the other refs are unchanged");
	return {
		commit,
		clone,
		npx: () => readFileSync(npxLog, "utf8"),
		files: git(origin, "ls-tree", "-r", "--name-only", BRANCH).split("\n"),
		/** A file of the result, as pushed. */
		show: (f: string) =>
			execFileSync("git", ["-C", origin, "show", `${BRANCH}:${f}`], {
				encoding: "utf8",
			}),
	};
}

test("in a shallow clone without USER, the script runs both suites at the commit asked for with the full history and a USER, and pushes each one's whole output and exit code to the result branch [FOX-278 AC6]", async () => {
	const r = await cloudRun(
		"runs",
		[
			"set -e",
			"echo yes > setup.done",
			'[ -n "$FOX_CLOUD" ]',
			"cd runner",
			"npx playwright install chromium",
		].join("\n"),
	);
	assert.deepEqual(r.files, ["e2e.exit", "e2e.tap", "unit.exit", "unit.tap"]);
	assert.equal(r.npx(), `${r.clone}/runner: playwright install chromium\n`);
	const numbers = Array.from({ length: LINES }, (_, i) => i + 1).join("\n");
	for (const [kind, code] of [
		["unit", 3],
		["e2e", 7],
	] as const) {
		assert.equal(r.show(`${kind}.exit`), `${code}\n`);
		const out = r.show(`${kind}.tap`);
		const head = out.slice(0, 500);
		assert.ok(out.startsWith(`${kind} starts\n`), head);
		assert.match(
			head,
			new RegExp(
				`^head=${r.commit} commits=${COMMITS - BEHIND} user=\\[\\S+\\]$`,
				"m",
			),
		);
		assert.match(head, /^setup=yes npx=\s*1$/m);
		assert.ok(out.includes(`${kind} on stderr\n`), head);
		assert.ok(out.includes(`\n${numbers}\n`), "every line is there");
		assert.ok(out.endsWith(`${kind} ends\n`), out.slice(-200));
	}
});

test("when .fox/worktree-setup fails, no suite runs and the result branch has only setup.log, with why [FOX-278 AC3]", async () => {
	const r = await cloudRun("setup-fails", 'echo "SETUP-MARK"\nexit 1');
	assert.deepEqual(r.files, ["setup.log"]);
	assert.match(r.show("setup.log"), /SETUP-MARK/);
});
