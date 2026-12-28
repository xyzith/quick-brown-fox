/**
 * FOX-172, a ticket's way into the base: the hand-in and the Accept push to
 * the remote `fox-sync`, the squash commit carries the new reference and
 * trailers, and a squash commit counts as holding its branch's work. Worlds: fixtures/finish-world.ts, the canonical copy a
 * bare repo in the test's temp dir.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, before, test } from "node:test";
import { inBase } from "../src/worktree.ts";
import {
	type FinishWorld,
	finishDevice,
	finishDone,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { workingTicket } from "./fixtures/rename.ts";
import { git, gitRepo } from "./fixtures/util.ts";

before(() => finishSetup("rename-accept-"));
afterEach(finishTeardown);

/** A session's ticket with one commit, handed in; returns the commit. */
async function handIn(w: FinishWorld, title: string) {
	const s = await workingTicket(w, title);
	await writeFile(join(s.worktree, "new.txt"), "new\n");
	git(s.worktree, "add", ".");
	git(s.worktree, "commit", "-qm", "Add new.txt");
	await s.call("status", { status: "review" });
	assert.equal(finishTicket(w, s.id).status, "review");
	return { id: s.id, head: git(s.worktree, "rev-parse", "HEAD") };
}

/** The canonical copy's branches besides main, as `<name> <commit>`. */
const branches = (w: FinishWorld) =>
	git(
		w.up,
		"for-each-ref",
		"--format=%(refname:short) %(objectname)",
		"refs/heads",
	)
		.split("\n")
		.filter((l) => l && !l.startsWith("main "));

test("the squash commit of an Accept is 「FOX-<id>: <title>」 with the trailers Fox-Ticket and Fox-Head [FOX-172 AC2]", async () => {
	const w = await finishWorld();
	await finishRunner(w, "nova");
	const d = await finishDevice(w);
	const { id, head } = await handIn(w, "Add a file");
	await d.accept(finishTicket(w, id));
	await finishDone(w, id);
	const message = git(w.up, "log", "-1", "--format=%B", "main");
	assert.equal(message.split("\n")[0], `FOX-${id}: Add a file`);
	const trailers = git(w.up, "log", "-1", "--format=%(trailers)", "main");
	assert.deepEqual(trailers.split("\n"), [
		`Fox-Ticket: ${id}`,
		`Fox-Head: ${head}`,
	]);
});

test("with the canonical copy as remote fox-sync, a hand-in pushes its branch there and an Accept pushes the base and deletes the branch [FOX-172 AC8]", async () => {
	const w = await finishWorld();
	const [remote] = git(w.clones.nova, "remote").split("\n");
	if (remote !== "fox-sync")
		git(w.clones.nova, "remote", "rename", remote, "fox-sync");
	await finishRunner(w, "nova");
	const d = await finishDevice(w);
	const { id, head } = await handIn(w, "Add a file");
	const pushed = branches(w);
	assert.equal(pushed.length, 1, pushed.join(", "));
	assert.ok(pushed[0].endsWith(` ${head}`), pushed[0]);
	await d.accept(finishTicket(w, id));
	await finishDone(w, id);
	assert.equal(git(w.up, "show", "main:new.txt"), "new");
	assert.deepEqual(branches(w), []);
	assert.equal(
		git(w.clones.nova, "rev-parse", "refs/remotes/fox-sync/main"),
		git(w.up, "rev-parse", "main"),
	);
});

test("a branch squashed onto the base counts as in it with its subject and trailers [FOX-172 AC9]", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rename-squash-"));
	try {
		const repo = gitRepo(join(dir, "repo"));
		git(repo, "switch", "-qc", "work");
		await writeFile(join(repo, "b.txt"), "b\n");
		git(repo, "add", ".");
		git(repo, "commit", "-qm", "work");
		const head = git(repo, "rev-parse", "HEAD");
		git(repo, "switch", "-q", "main");
		assert.equal(await inBase(repo, "work", "main"), false, "not in yet");
		git(repo, "merge", "-q", "--squash", "work");
		git(
			repo,
			"commit",
			"-qm",
			`FOX-7: Work\n\nFox-Ticket: 7\nFox-Head: ${head}`,
		);
		assert.equal(await inBase(repo, "work", "main"), true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
