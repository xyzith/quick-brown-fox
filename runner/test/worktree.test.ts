import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
	addWorktree,
	commitOnBase,
	discardWorktree,
	inBase,
	isSafeRef,
	removeWorktree,
	worktreeStatus,
} from "../src/worktree.ts";

let tmp: string;
let repo: string;
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-wt-"));
	repo = join(tmp, "repo");
	await mkdir(join(repo, "sub"), { recursive: true });
	git(tmp, "init", "-q", "-b", "main", repo);
	git(repo, "config", "user.email", "t@example.invalid");
	git(repo, "config", "user.name", "t");
	await writeFile(join(repo, "sub", "a.txt"), "a\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "init");
});
after(() => rm(tmp, { recursive: true, force: true }));

const ID = "0123abcd-0000-4000-8000-000000000000";
let n = 0;
const nextId = () => `${(++n).toString(16).padStart(8, "0")}${ID.slice(8)}`;

describe("worktree", () => {
	test("discard deletes a worktree whose repo is gone (a demo repo in a temp dir)", async () => {
		const gone = join(tmp, "gone-repo");
		git(tmp, "clone", "-q", repo, gone);
		const path = join(tmp, "wt", "gone");
		const { wt } = await addWorktree(gone, nextId(), path);
		await rm(gone, { recursive: true, force: true });
		await discardWorktree(wt);
		assert.ok(!existsSync(path));
	});

	test("adds fox/<id8> from the checked-out branch, keeping the subdir", async () => {
		const path = join(tmp, "wt", "1");
		const r = await addWorktree(join(repo, "sub"), ID, path);
		assert.equal(r.wt.repo, repo);
		assert.equal(r.wt.branch, "fox/0123abcd");
		assert.equal(r.wt.base, "main");
		assert.equal(r.cwd, join(path, "sub/"));
		assert.equal(git(path, "branch", "--show-current"), "fox/0123abcd");
		assert.ok(existsSync(join(path, "sub", "a.txt")));
	});

	test("an untouched worktree is removed with its branch", async () => {
		const path = join(tmp, "wt", "2");
		const { wt } = await addWorktree(repo, nextId(), path);
		assert.deepEqual(await removeWorktree(wt), { removed: true });
		assert.ok(!existsSync(path));
		assert.equal(git(repo, "branch", "--list", wt.branch), "");
	});

	test("uncommitted or untracked files keep it", async () => {
		const path = join(tmp, "wt", "3");
		const { wt } = await addWorktree(repo, nextId(), path);
		await writeFile(join(path, "new.txt"), "x\n");
		const r = await removeWorktree(wt);
		assert.equal(r.removed, false);
		assert.match(
			(r as { reason: string }).reason,
			/uncommitted.*\n\?\? new\.txt/s,
		);
		assert.ok(existsSync(path));
	});

	test("an unmerged commit keeps it; merged into base, it goes", async () => {
		const path = join(tmp, "wt", "4");
		const { wt } = await addWorktree(repo, nextId(), path);
		await writeFile(join(path, "b.txt"), "b\n");
		git(path, "add", ".");
		git(path, "commit", "-qm", "b");
		const r = await removeWorktree(wt);
		assert.deepEqual(r, {
			removed: false,
			reason: `${wt.branch} is not in main (neither merged nor squashed in by Accept)`,
		});
		git(repo, "merge", "-q", "--ff-only", wt.branch);
		assert.deepEqual(await removeWorktree(wt), { removed: true });
		assert.ok(!existsSync(path));
	});

	test("squashed onto base by 驗收 (its Fox-Head trailer), it goes; so does a worker branch merged into it; one with commits beyond the hand-in stays", async () => {
		const mk = async (name: string, base?: string) => {
			const path = join(tmp, "wt", name);
			const { wt } = await addWorktree(repo, nextId(), path, base);
			return { wt, path };
		};
		const commit = async (path: string, file: string) => {
			await writeFile(join(path, file), `${file}\n`);
			git(path, "add", ".");
			git(path, "commit", "-qm", file);
		};
		const lead = await mk("sq-lead");
		const worker = await mk("sq-worker");
		const workerOnLead = await mk("sq-worker2", lead.wt.branch);
		const late = await mk("sq-late");
		await commit(worker.path, "sq-w.txt");
		await commit(workerOnLead.path, "sq-w2.txt");
		await commit(late.path, "sq-late1.txt");
		git(lead.path, "merge", "-q", "--no-edit", worker.wt.branch);
		git(lead.path, "merge", "-q", "--no-edit", workerOnLead.wt.branch);
		git(lead.path, "merge", "-q", "--no-edit", late.wt.branch);
		await commit(lead.path, "sq-lead.txt");
		const head = git(lead.path, "rev-parse", "HEAD");
		await commit(late.path, "sq-late2.txt");
		const notYet = await removeWorktree(lead.wt);
		assert.equal(notYet.removed, false);
		git(repo, "merge", "-q", "--squash", head);
		// Not shaped like a 驗收's squash (no Fox-Ticket): does not count.
		git(repo, "commit", "-q", "-m", `by hand\n\nFox-Head: ${head}`);
		assert.equal((await removeWorktree(lead.wt)).removed, false);
		assert.ok((await worktreeStatus(lead.wt)).ahead > 0);
		git(
			repo,
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			`FOX-1: x\n\nFox-Ticket: 1\nFox-Head: ${head}`,
		);
		// 全部關閉 counts nothing as left behind.
		assert.equal((await worktreeStatus(lead.wt)).ahead, 0);
		// Another commit on top does not hide it.
		git(repo, "commit", "-q", "--allow-empty", "-m", "later");
		assert.deepEqual(await removeWorktree(worker.wt), { removed: true });
		assert.deepEqual(await removeWorktree(lead.wt), { removed: true });
		// Its base (the lead's branch) is gone: checked against main, where it was squashed.
		assert.deepEqual(await removeWorktree(workerOnLead.wt), { removed: true });
		assert.deepEqual(await removeWorktree(late.wt), {
			removed: false,
			reason: `${late.wt.branch} is not in main (neither merged nor squashed in by Accept)`,
		});
		assert.ok(!existsSync(lead.path) && !existsSync(worker.path));
		assert.equal(git(repo, "branch", "--list", lead.wt.branch), "");
	});

	test("a squash with no trailer counts only when the ticket's record names it; commits beyond the hand-in still keep the branch", async () => {
		const path = join(tmp, "wt", "rec");
		const { wt } = await addWorktree(repo, nextId(), path);
		const commit = async (file: string) => {
			await writeFile(join(path, file), "r\n");
			git(path, "add", ".");
			git(path, "commit", "-qm", file);
			return git(path, "rev-parse", "HEAD");
		};
		const first = await commit("rec1.txt");
		const head = await commit("rec2.txt");
		git(repo, "merge", "-q", "--squash", head);
		git(repo, "commit", "-qm", "feat: record");
		const squash = { commit: git(repo, "rev-parse", "HEAD"), head };
		const given = { commit: "0".repeat(40), head };
		assert.equal(await commitOnBase(repo, head, "main", [given]), undefined);
		assert.equal(
			await commitOnBase(repo, head, "main", [given, squash]),
			squash.commit,
		);
		assert.equal(
			await commitOnBase(repo, first, "main", [squash]),
			squash.commit,
		);
		// The hub did not say, or knows only one that never got there.
		assert.equal((await removeWorktree(wt)).removed, false);
		assert.equal((await removeWorktree(wt, [given])).removed, false);
		const late = await commit("rec3.txt");
		assert.equal(await commitOnBase(repo, late, "main", [squash]), undefined);
		assert.equal((await removeWorktree(wt, [squash])).removed, false);
		assert.equal((await worktreeStatus(wt, [squash])).ahead, 1);
		git(path, "reset", "-q", "--hard", head);
		// Another ticket's branch that had merged this one is squashed later.
		git(path, "commit", "-q", "--allow-empty", "-m", "another ticket's");
		const theirs = git(path, "rev-parse", "HEAD");
		git(path, "reset", "-q", "--hard", head);
		git(repo, "commit", "-q", "--allow-empty", "-m", "feat: another");
		const later = { commit: git(repo, "rev-parse", "HEAD"), head: theirs };
		assert.equal(
			await commitOnBase(repo, head, "main", [later, squash]),
			squash.commit,
		);
		assert.equal(
			await commitOnBase(repo, theirs, "main", [later, squash]),
			later.commit,
		);
		// Merged as it is, then part of a later hand-in: its own commit.
		const plain = git(repo, "rev-parse", "HEAD~1");
		assert.equal(
			await commitOnBase(repo, plain, "main", [
				{ commit: later.commit, head: later.commit },
			]),
			plain,
		);
		assert.deepEqual(await removeWorktree(wt, [squash]), { removed: true });
	});

	test("a squash commit naming a head that no longer exists hides nothing: an unmerged branch stays", async () => {
		const path = join(tmp, "wt", "sq-gone");
		const { wt } = await addWorktree(repo, nextId(), path);
		await writeFile(join(path, "gone.txt"), "g\n");
		git(path, "add", ".");
		git(path, "commit", "-qm", "unmerged");
		git(
			repo,
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			`FOX-2: y\n\nFox-Ticket: 2\nFox-Head: ${"0123456789".repeat(4)}`,
		);
		assert.equal((await removeWorktree(wt)).removed, false);
		assert.equal((await worktreeStatus(wt)).ahead, 1);
		// A branch that is gone is not "in base" either.
		assert.equal(await inBase(repo, "fox/no-such-branch", "main", []), false);
	});

	test("a Fox-Head trailer only in a branch's own commit (not on base's line) does not count", async () => {
		const path = join(tmp, "wt", "sq-fake");
		const { wt } = await addWorktree(repo, nextId(), path);
		await writeFile(join(path, "fake.txt"), "f\n");
		git(path, "add", ".");
		const self = git(path, "rev-parse", "HEAD");
		git(path, "commit", "-qm", `fake\n\nFox-Head: ${self}`);
		const side = join(tmp, "wt", "sq-side");
		const s = await addWorktree(repo, nextId(), side);
		await writeFile(join(side, "side.txt"), "s\n");
		git(side, "add", ".");
		git(
			side,
			"commit",
			"-qm",
			`side\n\nFox-Head: ${git(path, "rev-parse", "HEAD")}`,
		);
		git(repo, "merge", "-q", "--no-ff", "--no-edit", s.wt.branch);
		assert.equal((await removeWorktree(wt)).removed, false);
	});

	test("an explicit base is used; bad or unknown bases are refused", async () => {
		git(repo, "branch", "dev");
		const { wt } = await addWorktree(
			repo,
			nextId(),
			join(tmp, "wt", "5"),
			"dev",
		);
		assert.equal(wt.base, "dev");
		await assert.rejects(
			addWorktree(repo, nextId(), join(tmp, "wt", "6"), "nope"),
			/no such base/,
		);
		await assert.rejects(
			addWorktree(repo, nextId(), join(tmp, "wt", "7"), "--orphan"),
			/bad base/,
		);
		assert.equal(isSafeRef("feat/x-1"), true);
		assert.equal(isSafeRef("a b"), false);
	});

	test("outside a repo is an error", async () => {
		const plain = join(tmp, "plain");
		await mkdir(plain);
		await assert.rejects(
			addWorktree(plain, nextId(), join(tmp, "wt", "8")),
			/not a git repo/,
		);
	});
});

describe("worktreeStatus", () => {
	test("counts uncommitted files and commits ahead of base", async () => {
		const path = join(tmp, "wt", "st");
		const { wt } = await addWorktree(repo, nextId(), path);
		assert.deepEqual(await worktreeStatus(wt), { dirty: [], ahead: 0 });
		await writeFile(join(path, "c.txt"), "c\n");
		git(path, "add", ".");
		git(path, "commit", "-qm", "c");
		await writeFile(join(path, "d.txt"), "d\n");
		assert.deepEqual(await worktreeStatus(wt), {
			dirty: ["?? d.txt"],
			ahead: 1,
		});
		assert.deepEqual(await worktreeStatus({ ...wt, removed: true }), {
			dirty: [],
			ahead: 0,
		});
	});
});
