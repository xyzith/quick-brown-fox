import assert from "node:assert/strict";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { restoreSquash } from "../src/accept.ts";
import { checkMerged, hasAcceptCheck } from "../src/accept-check.ts";
import { emptyHomeSandbox } from "./fixtures/box.ts";
import { git, gitRepo } from "./fixtures/util.ts";

const root = mkdtempSync(join(tmpdir(), "fox-accept-check-"));
after(() => rmSync(root, { recursive: true, force: true }));
const stateDir = join(root, "state");
const worktree = join(stateDir, "accept-check", "example");

let n = 0;
/** A repo whose one commit has these .fox/ scripts; that commit. */
function repo(scripts: Record<string, string>) {
	const files = Object.entries(scripts).map(([k, v]) => [`.fox/${k}`, v]);
	const dir = gitRepo(join(root, `r${n++}`), {
		"a.txt": "a\n",
		...Object.fromEntries(files),
	});
	return { dir, commit: git(dir, "rev-parse", "HEAD") };
}

const check = (r: { dir: string; commit: string }, timeoutMs?: number) =>
	checkMerged(emptyHomeSandbox(), r.dir, r.commit, {
		name: "example",
		stateDir,
		timeoutMs,
		drainMs: 60_000,
	});

/** Nothing of the check is left: not on disk, not in git's list. */
function gone(dir: string) {
	assert.equal(existsSync(worktree), false);
	assert.equal(git(dir, "worktree", "list").split("\n").length, 1);
}

test("hasAcceptCheck: only a commit that has the script", async () => {
	const none = repo({});
	assert.equal(await hasAcceptCheck(none.dir, none.commit), false);
	const some = repo({ "accept-check": "true\n" });
	assert.equal(await hasAcceptCheck(some.dir, some.commit), true);
});

test("a passing check runs in the prepared worktree, without FOX_* set", async () => {
	const seen = join(root, "seen");
	const r = repo({
		"worktree-setup": "touch installed\n",
		"accept-check": `test -e installed\n{ pwd; env | grep ^FOX_ || true; } > ${seen}\n`,
	});
	process.env.FOX_LEAK = "1";
	try {
		assert.equal(await check(r), undefined);
	} finally {
		delete process.env.FOX_LEAK;
	}
	assert.equal(readFileSync(seen, "utf8").trim(), worktree);
	gone(r.dir);
});

test("a failing check or worktree-setup says why with its output, and leaves no worktree", async () => {
	const bad = repo({ "accept-check": "echo one\necho two >&2\nexit 3\n" });
	const why = (await check(bad)) ?? "";
	assert.match(why, /^\.fox\/accept-check failed \(exit 3\):/);
	assert.match(why, /one/);
	assert.match(why, /two/);
	gone(bad.dir);
	const setup = repo({
		"worktree-setup": "echo no packages\nexit 4\n",
		"accept-check": "true\n",
	});
	assert.match(
		(await check(setup)) ?? "",
		/^\.fox\/worktree-setup failed \(exit 4\):[\s\S]*no packages/,
	);
	gone(setup.dir);
});

test("a check past its time is killed and fails", async () => {
	const r = repo({ "accept-check": "echo began\nsleep 60\n" });
	assert.match(
		(await check(r, 3000)) ?? "",
		/failed \(killed\):\nbegan\n[\s\S]*check timed out/,
	);
	gone(r.dir);
});

test("a worktree left by a killed runner is replaced", async () => {
	const r = repo({ "accept-check": "test ! -e left\n" });
	git(r.dir, "worktree", "add", "-q", "--detach", worktree, r.commit);
	writeFileSync(join(worktree, "left"), "");
	assert.equal(await check(r), undefined);
	gone(r.dir);
});

test("restoreSquash: puts the commit back only while the base did not move", async () => {
	const { dir, commit } = repo({});
	git(dir, "commit", "-q", "--allow-empty", "-m", "squash");
	const squash = git(dir, "rev-parse", "HEAD");
	git(dir, "reset", "-q", "--hard", commit);
	assert.equal(await restoreSquash(dir, "other", squash), false);
	assert.equal(await restoreSquash(dir, "main", squash), true);
	assert.equal(git(dir, "rev-parse", "HEAD"), squash);
	git(dir, "reset", "-q", "--hard", commit);
	git(dir, "commit", "-q", "--allow-empty", "-m", "moved");
	const moved = git(dir, "rev-parse", "HEAD");
	assert.equal(await restoreSquash(dir, "main", squash), false);
	assert.equal(git(dir, "rev-parse", "HEAD"), moved);
});
