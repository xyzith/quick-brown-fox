/**
 * FOX-322 end to end: the script the Claude cloud session runs for any repo
 * (its arguments: fixtures/cloud-tests.ts), from the directory that holds the
 * session's shallow clones. The repo asked for has nothing of Quick Brown
 * Fox's own layout; its `.fox/` scripts note each run.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { CLOUD_SCRIPT } from "./fixtures/cloud-tests.ts";
import { markerLines } from "./fixtures/repo-world.ts";
import { childTestEnv, git, gitRepo, run } from "./fixtures/util.ts";

const FILE = "test/one.e2e.ts";
const TICKET = "claude/test-made-up-1";

const tmp = mkdtempSync(join(tmpdir(), "fox-e2e-cloud-script-"));
after(() => rm(tmp, { recursive: true, force: true }));

/** A session's directory with clones of made-up-repo and other-repo, and `outside` beside it. */
function session(name: string) {
	const dir = join(tmp, name);
	const ranLog = join(dir, "ran.log");
	const suite = (kind: string) =>
		`#!/usr/bin/env bash\necho "$(basename "$PWD") ${kind} $(cat a.txt) $(cat setup.done) $*" >> ${JSON.stringify(ranLog)}\necho "ok 1 - ${kind} ran"\necho "# pass 1"\n`;
	const at = {
		"made-up-repo": join(dir, "session", "made-up-repo"),
		"other-repo": join(dir, "session", "other-repo"),
		outside: join(dir, "outside"),
	};
	mkdirSync(join(dir, "session"), { recursive: true });
	const origins: string[] = [];
	let main = "";
	let snapshot = "";
	for (const [repo, clone] of Object.entries(at)) {
		const seed = gitRepo(join(dir, `seed-${repo}`), {
			"a.txt": "main\n",
			[FILE]: "\n",
			".fox/worktree-setup": "echo ready > setup.done\n",
			".fox/test-unit": suite("unit"),
			".fox/test-e2e": suite("e2e"),
		});
		const origin = join(dir, `${repo}.git`);
		git(dir, "clone", "-q", "--bare", seed, origin);
		git(dir, "clone", "-q", "--depth", "1", `file://${origin}`, clone);
		origins.push(origin);
		if (repo !== "made-up-repo") continue;
		main = git(seed, "rev-parse", "HEAD");
		// A ticket's snapshot: on no branch.
		writeFileSync(join(seed, "a.txt"), "snapshot\n");
		git(seed, "commit", "-qam", "snapshot");
		snapshot = git(seed, "rev-parse", "HEAD");
		git(seed, "push", "-q", origin, "HEAD:refs/fox/test/made-up");
	}
	return {
		main,
		snapshot,
		run: async (...args: string[]) => {
			const r = await run("bash", [CLOUD_SCRIPT, ...args], {
				cwd: join(dir, "session"),
				env: childTestEnv(),
			});
			return { code: r.code, said: `exit ${r.code}\n${r.stdout}${r.stderr}` };
		},
		ran: async () => (await markerLines(ranLog)).map((l) => l.trim()),
		/** Every ref of every origin. */
		refs: () => origins.map((o) => git(o, "for-each-ref")),
		/** The files on made-up-repo's result branch. */
		result: (branch: string) =>
			git(origins[0], "ls-tree", "-r", "--name-only", branch).split("\n"),
	};
}

test("a ticket's run: the script runs only e2e, only the given file, at a snapshot that is on no branch [FOX-322 AC3]", async () => {
	const s = session("ticket");
	const r = await s.run("made-up-repo", s.snapshot, TICKET, FILE);
	assert.equal(r.code, 0, r.said);
	assert.deepEqual(await s.ran(), [`made-up-repo e2e snapshot ready ${FILE}`]);
	assert.deepEqual(s.result(TICKET), ["e2e.exit", "e2e.tap"]);
});

test("a badly formatted repo name, commit, branch or file: the script ends with an error, runs no test and pushes nothing; the same call well formed runs [FOX-322 AC7]", async () => {
	const s = session("bad");
	const good = ["made-up-repo", s.snapshot, TICKET, FILE];
	const refs = s.refs();
	const bad: [string, number, string][] = [
		["a repo outside the session", 0, "../outside"],
		["no repo", 0, ""],
		["a short commit", 1, s.snapshot.slice(0, 12)],
		["a ref as the commit", 1, "refs/fox/test/made-up"],
		["a branch not under claude/", 2, "main"],
		["a refspec as the branch", 2, `${TICKET}:refs/heads/main`],
		["an option as the file", 3, "--list"],
		["an absolute file", 3, "/etc/hostname"],
		["a file outside the repo", 3, "../other-repo/test/one.e2e.ts"],
	];
	for (const [what, i, value] of bad) {
		const r = await s.run(...good.with(i, value));
		assert.notEqual(r.code, 0, `${what}: ${r.said}`);
		assert.deepEqual(await s.ran(), [], `${what}: no test ran`);
		assert.deepEqual(s.refs(), refs, `${what}: nothing pushed`);
	}
	const r = await s.run(...good);
	assert.equal(r.code, 0, r.said);
	assert.equal((await s.ran()).length, 1);
	assert.deepEqual(s.result(TICKET), ["e2e.exit", "e2e.tap"]);
});
