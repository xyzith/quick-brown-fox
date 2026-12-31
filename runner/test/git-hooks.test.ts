import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { gitArgs } from "../src/git-hooks.ts";

const dir = mkdtempSync(join(tmpdir(), "fox-git-links-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const git = (...args: string[]) =>
	execFileSync("git", [
		"-C",
		dir,
		"-c",
		"user.name=t",
		"-c",
		"user.email=t@example.com",
		...args,
	]);

test("no git outside the sandbox runs over a link a session left in the git dir", async () => {
	git("init", "-q", "-b", "main");
	git("commit", "-q", "--allow-empty", "-m", "one");
	const tree = join(dir, "tree");
	git("worktree", "add", "-q", "-b", "side", tree);
	assert.ok(await gitArgs(tree, ["status"]));
	writeFileSync(join(dir, "victim"), "mine");
	for (const at of [
		"logs/refs/remotes/fox-sync/main",
		"refs/remotes/fox-sync",
		"objects/pack/x.pack",
		"worktrees/tree/logs/x",
	]) {
		const link = join(dir, ".git", at);
		mkdirSync(join(link, ".."), { recursive: true });
		symlinkSync(join(dir, "victim"), link);
		for (const cwd of [dir, tree])
			for (const args of [["fetch"], ["push"]])
				await assert.rejects(gitArgs(cwd, args), /is a link/, at);
		rmSync(link);
	}
	assert.ok(await gitArgs(tree, ["push"]));
});

test("outside a repo the arguments are for git to refuse", async () => {
	const none = mkdtempSync(join(tmpdir(), "fox-no-repo-"));
	assert.deepEqual((await gitArgs(none, ["status"])).slice(-1), ["status"]);
	rmSync(none, { recursive: true });
});
