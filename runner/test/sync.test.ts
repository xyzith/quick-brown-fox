import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
	cloneRepo,
	hasCommitsText,
	initRepo,
	missingBase,
	pushHandIn,
	requireBase,
	syncBase,
} from "../src/sync.ts";

let tmp: string;
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
let n = 0;
const commit = async (repo: string, file = "a.txt") => {
	await writeFile(join(repo, file), `${++n}\n`);
	git(repo, "add", ".");
	git(repo, "commit", "-qm", `c${n}`);
	return git(repo, "rev-parse", "HEAD");
};
const ident = (repo: string) => {
	git(repo, "config", "user.email", "t@example.invalid");
	git(repo, "config", "user.name", "t");
};

/** `up` plays the Rho's ~/workspace/<repo>; `local` is the clone with fox-sync → up. */
async function pair(name: string) {
	const up = join(tmp, name, "up");
	const local = join(tmp, name, "local");
	git(tmp, "init", "-q", "-b", "main", up);
	ident(up);
	await commit(up);
	git(tmp, "clone", "-q", "-o", "fox-sync", up, local);
	ident(local);
	return { up, local };
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-sync-"));
});
after(() => rm(tmp, { recursive: true, force: true }));

describe("syncBase", () => {
	test("no fox-sync remote, or not a git repo: nothing to do", async () => {
		const plain = join(tmp, "plain");
		git(tmp, "init", "-q", "-b", "main", plain);
		ident(plain);
		const head = await commit(plain);
		const r = await syncBase(plain);
		assert.equal(r.ok, true);
		assert.match((r as { note: string }).note, /no fox-sync remote/);
		assert.equal(git(plain, "rev-parse", "HEAD"), head);
		assert.equal((await syncBase(tmp)).ok, true);
	});

	test("up to date: nothing changes", async () => {
		const { local } = await pair("equal");
		const head = git(local, "rev-parse", "HEAD");
		const r = await syncBase(local);
		assert.deepEqual(r, { ok: true, note: "main is up to date with fox-sync" });
		assert.equal(git(local, "rev-parse", "HEAD"), head);
	});

	test("fox-sync is ahead: local base is fast-forwarded (from a subdir too)", async () => {
		const { up, local } = await pair("ff");
		await commit(up);
		const tip = await commit(up, "b.txt");
		const r = await syncBase(local);
		assert.equal(r.ok, true, JSON.stringify(r));
		assert.match((r as { note: string }).note, /fast-forwarded main by 2/);
		assert.equal(git(local, "rev-parse", "main"), tip);
		assert.equal(git(local, "status", "--porcelain"), "");
	});

	test("local base only ahead of fox-sync: nothing to fast-forward, not refused", async () => {
		const { local } = await pair("ahead");
		await commit(local, "mine.txt");
		const head = await commit(local, "mine2.txt");
		assert.deepEqual(await syncBase(local), {
			ok: true,
			note: "main is ahead of fox-sync by 2; no fast-forward",
		});
		assert.equal(git(local, "rev-parse", "HEAD"), head);
	});

	test("diverged (both have commits the other lacks): refused", async () => {
		const { up, local } = await pair("diverged");
		await commit(local, "mine.txt");
		await commit(up, "theirs.txt");
		const before = git(local, "rev-parse", "HEAD");
		const both = await syncBase(local);
		assert.equal(both.ok, false);
		assert.match(
			(both as { reason: string }).reason,
			/local main and fox-sync diverged \(1 commit\(s\) only local, 1 only on fox-sync\/main\)/,
		);
		assert.equal(git(local, "rev-parse", "HEAD"), before, "untouched");
	});

	test("fetch fails: refused with git's message", async () => {
		const { local } = await pair("fetchfail");
		git(local, "remote", "set-url", "fox-sync", join(tmp, "nowhere"));
		const r = await syncBase(local);
		assert.equal(r.ok, false);
		assert.match(
			(r as { reason: string }).reason,
			/^Pre-start sync failed: git fetch fox-sync failed \(.+\)$/,
		);
	});

	test("the fast-forward fails (local edits in the way): refused", async () => {
		const { up, local } = await pair("dirty");
		await commit(up);
		await writeFile(join(local, "a.txt"), "local edit\n");
		const r = await syncBase(local);
		assert.equal(r.ok, false);
		assert.match(
			(r as { reason: string }).reason,
			/^Pre-start sync failed: cannot fast-forward main to fox-sync\/main \(/,
		);
	});

	test("fox-sync has no such branch, or HEAD is detached: nothing to do", async () => {
		const { local } = await pair("nobranch");
		git(local, "checkout", "-q", "-b", "topic");
		const r = await syncBase(local);
		assert.deepEqual(r, {
			ok: true,
			note: "fox-sync has no branch topic; no sync",
		});
		git(local, "checkout", "-q", "--detach");
		assert.equal((await syncBase(local)).ok, true);
	});
});

describe("requireBase (#33)", () => {
	/** A branch `work` one commit past `repo`'s current main. */
	const work = async (repo: string) => {
		git(repo, "checkout", "-q", "-b", "work");
		const head = await commit(repo, "w.txt");
		git(repo, "checkout", "-q", "main");
		return head;
	};

	test("no fox-sync: the branch must contain the local checked-out main", async () => {
		const plain = join(tmp, "rb-plain");
		git(tmp, "init", "-q", "-b", "main", plain);
		ident(plain);
		await commit(plain);
		const head = await work(plain);
		await requireBase(plain, head);
		const moved = await commit(plain);
		await assert.rejects(
			requireBase(plain, head),
			new RegExp(
				`does not contain the current base main \\(${moved.slice(0, 12)}\\).*merge main into your branch first \\(git merge main\\)`,
			),
		);
	});

	test("fox-sync: fetched first; the branch must contain fox-sync/main, and the local main too when it is ahead", async () => {
		const { up, local } = await pair("rb-sync");
		const head = await work(local);
		await requireBase(local, head);
		await commit(up);
		await assert.rejects(
			requireBase(local, head),
			/current base fox-sync\/main.*git merge fox-sync\/main/,
		);
		git(local, "checkout", "-q", "work");
		git(local, "merge", "-q", "--no-edit", "fox-sync/main");
		const merged = git(local, "rev-parse", "HEAD");
		git(local, "checkout", "-q", "main");
		await requireBase(local, merged);
		// Local main ahead of fox-sync (not deployed yet): still needed.
		git(local, "merge", "-q", "--ff-only", "fox-sync/main");
		await commit(local);
		await assert.rejects(
			requireBase(local, merged),
			/current base main \(.*git merge main\)/,
		);
	});

	test("the worktree's own base decides, not another branch checked out in the repo now", async () => {
		const repo = join(tmp, "rb-from");
		git(tmp, "init", "-q", "-b", "main", repo);
		ident(repo);
		await commit(repo);
		const head = await work(repo);
		git(repo, "checkout", "-q", "-b", "wip");
		await commit(repo);
		await assert.rejects(requireBase(repo, head), /current base wip/);
		// The checkout moved to another branch: never "merge wip", a blocker.
		await assert.rejects(requireBase(repo, head, "main"), (e: Error) => {
			assert.match(
				e.message,
				/has wip checked out, not this ticket's base main/,
			);
			assert.match(e.message, /Do not merge wip: report a ticket blocker/);
			return true;
		});
		assert.equal(await missingBase(repo, "work", head, "main"), undefined);
		git(repo, "checkout", "-q", "main");
		await requireBase(repo, head, "main");
		await commit(repo);
		await assert.rejects(requireBase(repo, head, "main"), /current base main/);
		// A base that is no branch (a commit) is not checked, not even fetched.
		git(repo, "remote", "add", "fox-sync", join(tmp, "nowhere"));
		await requireBase(repo, head, git(repo, "rev-parse", "HEAD"));
		git(repo, "remote", "remove", "fox-sync");
	});

	test("fox-sync without that branch: the local main decides; a failed fetch refuses; a detached HEAD is not checked", async () => {
		const { up, local } = await pair("rb-other");
		git(up, "branch", "-m", "main", "trunk");
		const head = await work(local);
		await requireBase(local, head);

		git(local, "remote", "set-url", "fox-sync", join(tmp, "nowhere"));
		await assert.rejects(
			requireBase(local, head),
			/git fetch fox-sync failed.*Try ticket status review again later/,
		);
		git(local, "remote", "remove", "fox-sync");
		git(local, "checkout", "-q", "--detach", "HEAD~0");
		await commit(local);
		await requireBase(local, head);
	});
});

describe("missingBase (#33)", () => {
	test("the base a handed-in branch lacks; nothing once the branch moved on or already has the base", async () => {
		const repo = join(tmp, "mb");
		git(tmp, "init", "-q", "-b", "main", repo);
		ident(repo);
		await commit(repo);
		git(repo, "checkout", "-q", "-b", "work");
		const handedIn = await commit(repo, "w.txt");
		git(repo, "checkout", "-q", "main");
		assert.equal(await missingBase(repo, "work", handedIn), undefined);
		await commit(repo);
		assert.equal(await missingBase(repo, "work", handedIn), "main");
		assert.equal(await missingBase(repo, "work", "f".repeat(40)), undefined);
		assert.equal(await missingBase(repo, "gone", handedIn), undefined);
		git(repo, "checkout", "-q", "--detach");
		assert.equal(await missingBase(repo, "work", handedIn), undefined);
	});
});

describe("pushHandIn: a hand-in goes to fox-sync", () => {
	test("pushed (forced: a re-hand-in replaces it); no fox-sync: nothing; a failed push throws for the session", async () => {
		const { up, local } = await pair("ph");
		git(local, "checkout", "-q", "-b", "fox/abcd1234");
		const first = await commit(local, "w.txt");
		await pushHandIn(local, "fox/abcd1234");
		assert.equal(git(up, "rev-parse", "fox/abcd1234"), first);
		git(local, "reset", "-q", "--hard", "HEAD~1");
		const second = await commit(local, "x.txt");
		await pushHandIn(local, "fox/abcd1234");
		assert.equal(git(up, "rev-parse", "fox/abcd1234"), second);
		git(local, "remote", "set-url", "fox-sync", join(tmp, "ph", "gone"));
		await assert.rejects(
			pushHandIn(local, "fox/abcd1234"),
			/cannot hand in: git push fox-sync fox\/abcd1234 failed/,
		);
		const plain = join(tmp, "ph-plain");
		git(tmp, "init", "-q", "-b", "main", plain);
		await pushHandIn(plain, "main");
	});
});

describe("cloneRepo (FOX-128)", () => {
	test("clones with remote fox-sync, making the parent dirs", async () => {
		const { up } = await pair("clone-ok");
		const dir = join(tmp, "clone-ok", "home", "work", "r");
		await cloneRepo(up, dir);
		assert.equal(git(dir, "remote"), "fox-sync");
		assert.equal(git(dir, "rev-parse", "HEAD"), git(up, "rev-parse", "HEAD"));
	});

	test("a failed clone leaves no dir and says git's reason; an existing dir is never touched", async () => {
		const dir = join(tmp, "clone-bad", "r");
		await assert.rejects(
			cloneRepo(join(tmp, "no-such-repo"), dir),
			/does not exist|not a git repository|Could not read/i,
		);
		assert.equal(existsSync(dir), false);
		const { local } = await pair("clone-there");
		await assert.rejects(cloneRepo(local, local), /already exists/);
		assert.ok(existsSync(join(local, ".git")));
	});
});

describe("initRepo (FOX-182)", () => {
	before(async () => {
		tmp = await mkdtemp(join(tmpdir(), "fox-init-"));
	});
	after(() => rm(tmp, { recursive: true, force: true }));
	const bare = (name: string) => {
		const url = join(tmp, `${name}.git`);
		execFileSync("git", ["init", "-q", "--bare", "-b", "main", url]);
		return url;
	};

	test("an empty remote: one README.md commit on main, fox-sync set, pushed", async () => {
		const url = bare("empty");
		const dir = join(tmp, "work", "empty");
		await initRepo("empty", url, dir);
		assert.equal(git(dir, "branch", "--show-current"), "main");
		assert.equal(git(dir, "remote", "get-url", "fox-sync"), url);
		assert.equal(git(url, "rev-parse", "main"), git(dir, "rev-parse", "HEAD"));
		assert.equal(git(url, "ls-tree", "-r", "--name-only", "main"), "README.md");
		assert.equal(git(url, "show", "main:README.md"), "# empty");
		assert.equal(git(dir, "status", "--porcelain"), "");
	});

	test("a remote with commits is refused saying so, nothing made, the remote unchanged", async () => {
		const url = bare("used");
		const seed = join(tmp, "seed");
		git(tmp, "init", "-q", "-b", "main", seed);
		ident(seed);
		await commit(seed);
		git(seed, "push", "-q", url, "main");
		const before = git(url, "show-ref");
		const dir = join(tmp, "work", "used");
		await assert.rejects(initRepo("used", url, dir), {
			message: hasCommitsText(url),
		});
		assert.equal(existsSync(dir), false);
		assert.equal(git(url, "show-ref"), before);
	});

	test("an unreachable remote or an existing dir: refused, nothing left behind", async () => {
		const gone = join(tmp, "gone.git");
		const dir = join(tmp, "work", "gone");
		await assert.rejects(initRepo("gone", gone, dir), /cannot read/);
		assert.equal(existsSync(dir), false);
		await assert.rejects(initRepo("x", bare("x"), tmp), /already exists/);
	});

	test("a failed push removes the new dir", async () => {
		const url = bare("hooked");
		git(url, "config", "core.hooksPath", join(url, "hooks"));
		await writeFile(join(url, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", {
			mode: 0o755,
		});
		const dir = join(tmp, "work", "hooked");
		await assert.rejects(initRepo("hooked", url, dir));
		assert.equal(existsSync(dir), false);
	});
});
