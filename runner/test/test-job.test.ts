import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { snapshot } from "../src/test-job.ts";
import { emptyHomeSandbox } from "./fixtures/box.ts";

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
const boxes = mkdtempSync(join(tmpdir(), "fox-box-"));
after(() => rm(boxes, { recursive: true, force: true }));
let tmp: string | undefined;
after(() => (tmp ? rm(tmp, { recursive: true, force: true }) : undefined));

describe("snapshot (FOX-122)", () => {
	test("takes staged, unstaged and untracked changes; leaves worktree, index and refs alone", async () => {
		tmp = await mkdtemp(join(tmpdir(), "fox-snapshot-"));
		git(tmp, "init", "-q", "-b", "main");
		git(tmp, "config", "user.email", "t@example.invalid");
		git(tmp, "config", "user.name", "t");
		await writeFile(join(tmp, ".gitignore"), "ignored.txt\n");
		await writeFile(join(tmp, "a.txt"), "1\n");
		await writeFile(join(tmp, "b.txt"), "1\n");
		git(tmp, "add", ".");
		git(tmp, "commit", "-qm", "c1");
		const head = git(tmp, "rev-parse", "HEAD");
		await writeFile(join(tmp, "a.txt"), "staged\n");
		git(tmp, "add", "a.txt");
		await writeFile(join(tmp, "b.txt"), "unstaged\n");
		await writeFile(join(tmp, "new.txt"), "untracked\n");
		await writeFile(join(tmp, "ignored.txt"), "x\n");
		const status = git(tmp, "status", "--porcelain");
		const index = await readFile(join(tmp, ".git", "index"));
		const refs = git(tmp, "for-each-ref");

		const c = await snapshot(emptyHomeSandbox(), tmp, "j1");
		assert.equal(git(tmp, "rev-parse", `${c}^`), head);
		assert.equal(git(tmp, "show", `${c}:a.txt`), "staged");
		assert.equal(git(tmp, "show", `${c}:b.txt`), "unstaged");
		assert.equal(git(tmp, "show", `${c}:new.txt`), "untracked");
		assert.throws(() => git(tmp as string, "show", `${c}:ignored.txt`));
		assert.equal(git(tmp, "status", "--porcelain"), status);
		assert.deepEqual(await readFile(join(tmp, ".git", "index")), index);
		assert.equal(git(tmp, "for-each-ref"), refs);
	});

	test("takes a same-size edit made in the second the index was written", async () => {
		const dir = await mkdtemp(join(tmpdir(), "fox-snap-racy-"));
		try {
			git(dir, "init", "-q", "-b", "main");
			git(dir, "config", "user.email", "t@example.invalid");
			git(dir, "config", "user.name", "t");
			await writeFile(join(dir, "slow.txt"), "0\n");
			git(dir, "add", ".");
			git(dir, "commit", "-qm", "c1");
			await writeFile(join(dir, "slow.txt"), "5\n");
			await new Promise((r) => setTimeout(r, 1100));
			const c = await snapshot(emptyHomeSandbox(), dir, "j2");
			assert.equal(git(dir, "show", `${c}:slow.txt`), "5");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
