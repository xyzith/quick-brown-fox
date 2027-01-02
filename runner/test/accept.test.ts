import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type { Squash } from "@fox/shared";
import {
	checkMerge,
	conflictBackText,
	deliveryHead,
	dropSquash,
	isConflictNote,
	isMergedNote,
	mergedText,
	mergeTicket,
	publishBase,
	runDeploy,
} from "../src/accept.ts";
import { isBranchName } from "../src/worktree.ts";

const root = mkdtempSync(join(tmpdir(), "fox-accept-"));
after(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@t",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@t",
		},
	}).trim();

let n = 0;
/** A repo on main with one commit, and branch `work` one commit ahead. */
function repo() {
	const dir = join(root, `r${n++}`);
	mkdirSync(dir);
	git(dir, "init", "-q", "-b", "main");
	// The squash commit (accept.ts) runs without this env: the repo's own
	// identity, not the machine's (a host may have none).
	git(dir, "config", "user.name", "t");
	git(dir, "config", "user.email", "t@t");
	writeFileSync(join(dir, "a.txt"), "a\n");
	git(dir, "add", ".");
	git(dir, "commit", "-qm", "init");
	git(dir, "checkout", "-qb", "work");
	writeFileSync(join(dir, "b.txt"), "b\n");
	git(dir, "add", ".");
	git(dir, "commit", "-qm", "work");
	git(dir, "checkout", "-q", "main");
	return { dir, head: git(dir, "rev-parse", "work") };
}

/** What the hub knows: every squash told to it, over all the test repos. */
const squashes: Squash[] = [];

const input = (dir: string, head: string) => ({
	title: "feat: thing",
	repo: dir,
	branch: "work",
	head,
	squashes,
	record: async (commit: string) => {
		squashes.push({ commit, head });
	},
});

describe("accept: delivery and merge", () => {
	test("branch names: plain refs only", () => {
		for (const b of ["fox/ab12cd34", "feature/x", "a.b_c-d"])
			assert.ok(isBranchName(b), b);
		for (const b of ["-x", "a..b", "a b", "x/", "x.lock", "", "a;b"])
			assert.ok(!isBranchName(b), b);
	});

	test("deliveryHead: the branch's commit; the base or a missing branch is refused", async () => {
		const { dir, head } = repo();
		assert.equal(await deliveryHead(dir, "work"), head);
		await assert.rejects(deliveryHead(dir, "main"), /checked-out base/);
		await assert.rejects(deliveryHead(dir, "nope"), /no branch nope/);
	});

	test("squashes the handed-in commit into one single-parent commit: its title, the branch's commit messages, no trailers; again → already in, no second commit", async () => {
		const { dir, head } = repo();
		const main = git(dir, "rev-parse", "main");
		const r = await mergeTicket(input(dir, head));
		assert.ok(r.ok);
		assert.equal(r.already, false);
		assert.equal(r.base, "main");
		assert.equal(git(dir, "log", "-1", "--format=%B"), "feat: thing\n\nwork");
		assert.equal(git(dir, "log", "-1", "--format=%P"), main);
		assert.equal(
			git(dir, "rev-parse", "HEAD^{tree}"),
			git(dir, "rev-parse", `${head}^{tree}`),
		);
		assert.equal(git(dir, "status", "--porcelain"), "");
		assert.equal(existsSync(join(dir, ".git", "SQUASH_MSG")), false);
		const again = await mergeTicket(input(dir, head));
		assert.ok(again.ok && again.already);
		assert.equal(again.merged, r.merged);
		assert.equal(git(dir, "rev-list", "--count", "HEAD"), "2");
		assert.match(
			mergedText("work", r),
			/^work squashed into main \([0-9a-f]{8}\)$/,
		);
		// Notes of either wording read back as merged.
		assert.ok(
			isMergedNote(
				`Accept failed: ${mergedText("work", r)}, but the deploy failed`,
			),
		);
		assert.ok(
			isMergedNote("驗收失敗：work 已 merge 進 main（12345678），但部署失敗"),
		);
		assert.ok(
			isMergedNote(
				`Accept failed: ${mergedText("work", again)}, but the deploy failed`,
			),
		);
	});

	test("a merge.ff=false config does not stop the squash", async () => {
		const { dir, head } = repo();
		git(dir, "config", "merge.ff", "false");
		const r = await mergeTicket(input(dir, head));
		assert.ok(r.ok && !r.already, !r.ok ? r.reason : "");
		assert.equal(git(dir, "log", "-1", "--format=%P").split(" ").length, 1);
	});

	test("an older 驗收's merge commit still counts as already in", async () => {
		const { dir, head } = repo();
		git(dir, "merge", "-q", "--no-ff", "--no-edit", "work");
		const r = await mergeTicket(input(dir, head));
		assert.ok(r.ok && r.already);
	});

	test("a branch whose changes main already has: an empty squash commit is still the record", async () => {
		const { dir, head } = repo();
		writeFileSync(join(dir, "b.txt"), "b\n");
		git(dir, "add", ".");
		git(dir, "commit", "-qm", "same change");
		const r = await mergeTicket(input(dir, head));
		assert.ok(r.ok && !r.already);
		assert.equal(git(dir, "log", "-1", "--format=%s"), "feat: thing");
		assert.ok((await mergeTicket(input(dir, head))).ok);
		assert.equal(git(dir, "rev-list", "--count", "HEAD"), "3");
	});

	test("the checkout's commit hooks do not run on the squash commit", async () => {
		const { dir, head } = repo();
		const hooks = join(dir, ".git", "hooks");
		const ran = join(root, `hook-ran${n++}`);
		mkdirSync(hooks, { recursive: true });
		// A global core.hooksPath would hide these hooks from git.
		git(dir, "config", "core.hooksPath", hooks);
		writeFileSync(join(hooks, "post-merge"), `#!/bin/sh\ntouch ${ran}\n`, {
			mode: 0o755,
		});
		writeFileSync(
			join(dir, ".git", "hooks", "pre-commit"),
			"#!/bin/sh\nexit 1\n",
		);
		chmodSync(join(dir, ".git", "hooks", "pre-commit"), 0o755);
		writeFileSync(
			join(dir, ".git", "hooks", "prepare-commit-msg"),
			'#!/bin/sh\nprintf "[main] %s" "$(cat "$1")" > "$1"\n',
		);
		chmodSync(join(dir, ".git", "hooks", "prepare-commit-msg"), 0o755);
		const r = await mergeTicket(input(dir, head));
		assert.ok(r.ok && !r.already, !r.ok ? r.reason : "");
		assert.equal(existsSync(ran), false, "the post-merge hook ran");
		assert.equal(git(dir, "status", "--porcelain"), "");
		assert.equal(git(dir, "log", "-1", "--format=%s"), "feat: thing");
	});

	test("the squash body leaves out the commits of another hand-in already squashed onto the base (a prerequisite's branch merged in)", async () => {
		const { dir, head: first } = repo();
		// Ticket 9 (branch work) is accepted first.
		assert.ok((await mergeTicket(input(dir, first))).ok);
		// Ticket 10's branch forked from old main and merged work in.
		git(dir, "checkout", "-qb", "next", `${first}~1`);
		git(dir, "merge", "-q", "--no-ff", "-m", "merge work", "work");
		writeFileSync(join(dir, "c.txt"), "c\n");
		git(dir, "add", ".");
		git(dir, "commit", "-qm", "next step");
		// A hand-in contains the base: main (with ticket 9's squash) merged in.
		git(dir, "merge", "-q", "--no-ff", "-m", "merge main", "main");
		const head = git(dir, "rev-parse", "HEAD");
		git(dir, "checkout", "-q", "main");
		const r = await mergeTicket({
			...input(dir, head),
			title: "fix: next",
			branch: "next",
		});
		assert.ok(r.ok && !r.already, !r.ok ? r.reason : "");
		assert.equal(
			git(dir, "log", "-1", "--format=%B"),
			"fix: next\n\nnext step",
		);
	});

	test("the squash is told before the base moves; the telling fails: nothing changed", async () => {
		const { dir, head } = repo();
		const before = git(dir, "rev-parse", "HEAD");
		let told = "";
		const r = await mergeTicket({
			...input(dir, head),
			record: async (commit) => {
				told = commit;
				assert.equal(git(dir, "rev-parse", "HEAD"), before);
				throw new Error("the hub is away");
			},
		});
		assert.ok(!r.ok && /the hub is away/.test(r.reason));
		assert.match(told, /^[0-9a-f]{40}$/);
		assert.equal(git(dir, "rev-parse", "HEAD"), before);
		assert.equal(git(dir, "status", "--porcelain"), "");
	});

	test("a hand-in without a description is refused, unless it is already in", async () => {
		const { dir, head } = repo();
		const untitled = { ...input(dir, head), title: undefined };
		const r = await mergeTicket(untitled);
		assert.ok(!r.ok && /no description/.test(r.reason));
		const done = await mergeTicket(input(dir, head));
		assert.ok(done.ok);
		const again = await mergeTicket(untitled);
		assert.ok(again.ok && again.already);
		assert.equal(again.merged, done.merged);
	});

	test("refused: branch moved since hand-in, dirty checkout, conflict (aborted)", async () => {
		const a = repo();
		git(a.dir, "checkout", "-q", "work");
		writeFileSync(join(a.dir, "later.txt"), "later\n");
		git(a.dir, "add", ".");
		git(a.dir, "commit", "-qm", "later");
		git(a.dir, "checkout", "-q", "main");
		const moved = await mergeTicket(input(a.dir, a.head));
		assert.ok(!moved.ok && /changed after the hand-in/.test(moved.reason));

		const b = repo();
		writeFileSync(join(b.dir, "a.txt"), "edited\n");
		const dirty = await mergeTicket(input(b.dir, b.head));
		assert.ok(!dirty.ok && /uncommitted changes/.test(dirty.reason));

		const c = repo();
		// The branch also adds a file: the cancelled squash must not leave it.
		git(c.dir, "checkout", "-q", "work");
		writeFileSync(join(c.dir, "new.txt"), "new\n");
		git(c.dir, "add", ".");
		git(c.dir, "commit", "-qm", "new");
		c.head = git(c.dir, "rev-parse", "HEAD");
		git(c.dir, "checkout", "-q", "main");
		writeFileSync(join(c.dir, "b.txt"), "other\n");
		git(c.dir, "add", ".");
		git(c.dir, "commit", "-qm", "clash");
		const before = git(c.dir, "rev-parse", "HEAD");
		const clash = await mergeTicket(input(c.dir, c.head));
		assert.ok(!clash.ok && /conflicted/.test(clash.reason));
		// Which files conflicted, for the note that sends it back (#35).
		assert.deepEqual(clash.conflict, { base: "main", files: ["b.txt"] });
		assert.match(
			conflictBackText("main", ["b.txt", "c.txt"]),
			/^Accept: merge into main conflicted, cancelled.*conflicting files: b\.txt, c\.txt.*goes back to its session/,
		);
		assert.equal(!moved.ok && moved.conflict, undefined);
		assert.equal(!dirty.ok && dirty.conflict, undefined);
		// The hub's note on it reads back as a conflict (#33).
		assert.equal(isConflictNote(`Accept failed: ${clash.reason}`), true);
		assert.equal(isConflictNote(clash.reason), false);
		assert.equal(isConflictNote(`Accept failed: ${dirty.reason}`), false);
		assert.equal(git(c.dir, "rev-parse", "HEAD"), before);
		assert.equal(git(c.dir, "status", "--porcelain"), "");
		assert.equal(existsSync(join(c.dir, "new.txt")), false);
		assert.equal(existsSync(join(c.dir, ".git", "SQUASH_MSG")), false);
	});
});

describe("accept with a fox-sync remote (the canonical copy)", () => {
	/**
	 * A bare fox-sync, the Rho's clone of it (with branch `work` pushed there,
	 * as a hand-in does) and NOVA's clone, both on main.
	 */
	function synced() {
		const rho = repo();
		const up = join(root, `up${n++}.git`);
		execFileSync("git", ["clone", "-q", "--bare", rho.dir, up]);
		const nova = join(root, `nova${n++}`);
		execFileSync("git", [
			"clone",
			"-q",
			"-o",
			"fox-sync",
			"--branch",
			"main",
			up,
			nova,
		]);
		git(nova, "config", "user.name", "t");
		git(nova, "config", "user.email", "t@t");
		return { rho: rho.dir, head: rho.head, up, nova };
	}

	test("the hand-in is read from fox-sync, wherever it ran; squash, push main, delete the branch there", async () => {
		const s = synced();
		const r = await mergeTicket(input(s.nova, s.head));
		assert.ok(r.ok && !r.already, JSON.stringify(r));
		// Only the commit came over: no branch or check ref left on NOVA.
		assert.equal(git(s.nova, "for-each-ref", "refs/fox-check"), "");
		assert.throws(() =>
			git(s.nova, "rev-parse", "-q", "--verify", "refs/heads/work"),
		);
		const p = await publishBase(s.nova, r.base, "work");
		assert.deepEqual(p, { ok: true, pushed: true });
		assert.equal(
			git(s.up, "rev-parse", "main"),
			git(s.nova, "rev-parse", "HEAD"),
		);
		assert.throws(() =>
			git(s.up, "rev-parse", "-q", "--verify", "refs/heads/work"),
		);
		// Again (a retry after a failed deploy): already in, though the
		// branch is gone from fox-sync; the push and the delete are no-ops.
		const again = await mergeTicket(input(s.nova, s.head));
		assert.ok(again.ok && again.already, JSON.stringify(again));
		assert.deepEqual(await publishBase(s.nova, "main", "work"), {
			ok: true,
			pushed: true,
		});
	});

	test("the branch on fox-sync moved since the hand-in, or is missing: refused, nothing changed", async () => {
		const s = synced();
		git(s.rho, "checkout", "-q", "work");
		writeFileSync(join(s.rho, "c.txt"), "c\n");
		git(s.rho, "add", ".");
		git(s.rho, "commit", "-qm", "later");
		git(s.rho, "push", "-q", "-f", s.up, "work");
		const before = git(s.nova, "rev-parse", "HEAD");
		const moved = await mergeTicket(input(s.nova, s.head));
		assert.ok(
			!moved.ok && /changed after the hand-in/.test(moved.reason),
			JSON.stringify(moved),
		);
		git(s.up, "branch", "-D", "work");
		const gone = await mergeTicket(input(s.nova, s.head));
		assert.ok(
			!gone.ok && /Branch work not found on fox-sync/.test(gone.reason),
		);
		assert.equal(git(s.nova, "rev-parse", "HEAD"), before);
	});

	test("a NOVA ticket's branch checked out in its worktree: compared with fox-sync, local must agree", async () => {
		const s = synced();
		git(s.nova, "fetch", "-q", "fox-sync", "work:work");
		const wt = join(root, `wt${n++}`);
		git(s.nova, "worktree", "add", "-q", wt, "work");
		const ok = await checkMerge({ repo: s.nova, branch: "work", head: s.head });
		assert.ok(ok.ok, JSON.stringify(ok));
		writeFileSync(join(wt, "d.txt"), "d\n");
		git(wt, "add", ".");
		git(wt, "commit", "-qm", "local only");
		const local = await mergeTicket(input(s.nova, s.head));
		assert.ok(
			!local.ok &&
				/work \(local\) changed after the hand-in/.test(local.reason),
		);
	});

	test("push refused (main moved on fox-sync): the 驗收 fails; no fox-sync: nothing pushed", async () => {
		const s = synced();
		const r = await mergeTicket(input(s.nova, s.head));
		assert.ok(r.ok);
		git(s.rho, "checkout", "-q", "main");
		writeFileSync(join(s.rho, "e.txt"), "e\n");
		git(s.rho, "add", ".");
		git(s.rho, "commit", "-qm", "elsewhere");
		git(s.rho, "push", "-q", s.up, "main");
		const p = await publishBase(s.nova, "main", "work");
		assert.ok(!p.ok && /push of main to fox-sync failed/.test(p.reason));
		assert.equal(p.ok || p.rejected, true, "refused as the base moved on");
		// FOX-68: the squash comes off again (only that commit, on top).
		assert.equal(await dropSquash(s.nova, s.head), false);
		const squash = git(s.nova, "rev-parse", "HEAD");
		assert.equal(await dropSquash(s.nova, squash), true);
		assert.equal(
			git(s.nova, "rev-parse", "HEAD"),
			git(s.nova, "rev-parse", `${squash}~1`),
		);
		assert.equal(git(s.nova, "status", "--porcelain"), "");
		// A push that fails for another reason is no refusal of a moved base.
		git(s.nova, "remote", "set-url", "fox-sync", join(root, "nowhere.git"));
		const gone = await publishBase(s.nova, "main", "work");
		assert.ok(!gone.ok && !gone.rejected);
		const plain = repo();
		assert.deepEqual(await publishBase(plain.dir, "main", "work"), {
			ok: true,
			pushed: false,
		});
	});
});

describe("accept: deploy script (FOX-128: the text from the repo settings)", () => {
	/** For a script that leaves nothing running: its log is whole, however late. */
	const drainMs = 60_000;

	test("runs with bash in the checkout's top level: exit code, output tail and log", async () => {
		const { dir } = repo();
		const logs = join(root, `logs${n++}`);
		const good = await runDeploy(
			dir,
			'echo "deploying $FOX_TICKET in $PWD"\n',
			9,
			logs,
			undefined,
			drainMs,
		);
		assert.ok(good.ok && good.code === 0);
		assert.match(good.tail, /deploying 9 in /);
		assert.equal(good.log, join(logs, "deploys", "ticket-9.log"));
		assert.match(readFileSync(good.log, "utf8"), /deploying 9/);

		const bad = await runDeploy(
			dir,
			"echo broke >&2\nexit 3\n",
			9,
			logs,
			undefined,
			drainMs,
		);
		assert.ok(!bad.ok && bad.code === 3);
		assert.match(bad.tail, /broke/);
	});

	test("a deploy that runs too long is killed", async () => {
		const { dir } = repo();
		const r = await runDeploy(
			dir,
			"sleep 30\n",
			9,
			join(root, `logs${n++}`),
			300,
		);
		assert.ok(!r.ok);
		assert.match(r.tail, /timed out/);
	});

	test("a deploy that runs too long ends though it left a process in a group of its own, which lives on", async () => {
		const { dir } = repo();
		const r = await runDeploy(
			dir,
			// It says its pid itself: by then it is in its own group.
			"setsid bash -c 'echo left $$; exec sleep 30' &\nsleep 30\n",
			9,
			join(root, `logs${n++}`),
			3000,
		);
		const pid = Number(/left (\d+)/.exec(r.tail)?.[1]);
		assert.ok(pid, r.tail);
		// Throws when it is gone.
		process.kill(pid, "SIGKILL");
		assert.ok(!r.ok && r.code === null);
		assert.match(r.tail, /timed out/);
	});

	test("all the output is in the log, also what a helper passes on late or what came before a write to /dev/stderr", async () => {
		const { dir } = repo();
		const r = await runDeploy(
			dir,
			`exec > >(all=$(cat); sleep 0.1; echo "$all") 2>&1
seq 200000
echo cause
echo more > /dev/stderr
echo broke
exit 4
`,
			9,
			join(root, `logs${n++}`),
			undefined,
			drainMs,
		);
		assert.equal(r.code, 4);
		assert.match(r.tail, /cause\n(.*\n)?broke$/);
		assert.match(readFileSync(r.log, "utf8"), /^1\n2\n.*\n200000\ncause\n/s);
		const plain = await runDeploy(
			dir,
			"seq 200000\necho cause\necho more > /dev/stderr\necho broke\nexit 4\n",
			9,
			join(root, `logs${n++}`),
			undefined,
			drainMs,
		);
		assert.match(
			readFileSync(plain.log, "utf8"),
			/^1\n2\n.*\n200000\ncause\n.*broke\n$/s,
		);
	});

	test("a failed deploy's own error is in the tail though what it left running keeps writing", async () => {
		const { dir } = repo();
		const r = await runDeploy(
			dir,
			`logged() { until grep -q cause "$FOX_RUNNER_STATE/deploys/ticket-$FOX_TICKET.log"; do sleep 0.05; done; }
(logged; while :; do echo noise; sleep 0.1; done) &
echo $! > pid
echo cause
logged
exit 5
`,
			9,
			join(root, `logs${n++}`),
			60_000,
		);
		process.kill(Number(readFileSync(join(dir, "pid"), "utf8")), "SIGKILL");
		assert.equal(r.code, 5);
		assert.match(r.tail, /cause/);
	});

	test("what an earlier deploy of the ticket left running does not write into the next one's log", async () => {
		const { dir } = repo();
		const logs = join(root, `logs${n++}`);
		const go = join(dir, "go");
		const gone = join(dir, "gone");
		await runDeploy(
			dir,
			`(until [ -e ${go} ]; do sleep 0.05; done; echo stale; touch ${gone}) &\n`,
			9,
			logs,
		);
		const r = await runDeploy(
			dir,
			`echo first; touch ${go}; until [ -e ${gone} ]; do sleep 0.05; done; echo last\n`,
			9,
			logs,
			10_000,
			drainMs,
		);
		assert.ok(r.ok);
		assert.equal(readFileSync(r.log, "utf8"), "first\nlast\n");
	});
});

describe("checkMerge (#34): a trial merge that changes nothing", () => {
	const state = (dir: string) => [
		git(dir, "rev-parse", "HEAD"),
		git(dir, "status", "--porcelain"),
		git(dir, "for-each-ref", "--format=%(refname) %(objectname)"),
	];

	test("a clean branch: no files; a conflicting one: its files; HEAD, index, worktree and refs untouched", async () => {
		const { dir, head } = repo();
		const before = state(dir);
		const r = await checkMerge({ repo: dir, branch: "work", head });
		assert.deepEqual(r, {
			ok: true,
			base: "main",
			baseHead: before[0],
			files: [],
		});
		// main changes a.txt one way, a branch the other way.
		git(dir, "checkout", "-qb", "clash");
		writeFileSync(join(dir, "a.txt"), "clash\n");
		writeFileSync(join(dir, "c d.txt"), "c\n");
		git(dir, "add", ".");
		git(dir, "commit", "-qm", "clash");
		git(dir, "checkout", "-q", "main");
		writeFileSync(join(dir, "a.txt"), "main\n");
		writeFileSync(join(dir, "c d.txt"), "main\n");
		git(dir, "add", ".");
		git(dir, "commit", "-qm", "main");
		const clash = git(dir, "rev-parse", "clash");
		const mid = state(dir);
		const c = await checkMerge({ repo: dir, branch: "clash", head: clash });
		assert.ok(c.ok);
		assert.deepEqual(c.files, ["a.txt", "c d.txt"]);
		assert.deepEqual(state(dir), mid);
	});

	test("a branch moved since the hand-in, a missing branch or a detached HEAD: no result", async () => {
		const { dir, head } = repo();
		const moved = await checkMerge({
			repo: dir,
			branch: "work",
			head: "f".repeat(40),
		});
		assert.ok(!moved.ok && /changed after the hand-in/.test(moved.reason));
		const none = await checkMerge({ repo: dir, branch: "nope", head });
		assert.ok(!none.ok && /Branch nope not found/.test(none.reason));
		git(dir, "checkout", "-q", "--detach");
		const det = await checkMerge({ repo: dir, branch: "work", head });
		assert.ok(!det.ok && /detached/.test(det.reason));
	});

	test("with fox-sync: the hand-in and the base are read from there; a clone behind fox-sync's base checks against fox-sync's (FOX-68)", async () => {
		const up = repo();
		const bare = join(root, `up${n++}.git`);
		execFileSync("git", ["clone", "-q", "--bare", up.dir, bare]);
		const behind = join(root, `behind${n++}`);
		execFileSync("git", [
			"clone",
			"-q",
			"-o",
			"fox-sync",
			"--branch",
			"main",
			bare,
			behind,
		]);
		// fox-sync's main moves on a.txt after this clone was made.
		git(up.dir, "remote", "add", "fox-sync", bare);
		git(up.dir, "checkout", "-qb", "clash", "main");
		writeFileSync(join(up.dir, "a.txt"), "clash\n");
		git(up.dir, "add", ".");
		git(up.dir, "commit", "-qm", "clash");
		const clash = git(up.dir, "rev-parse", "HEAD");
		git(up.dir, "push", "-q", "fox-sync", "clash");
		git(up.dir, "checkout", "-q", "main");
		writeFileSync(join(up.dir, "a.txt"), "main\n");
		git(up.dir, "add", ".");
		git(up.dir, "commit", "-qm", "main moved");
		git(up.dir, "push", "-q", "fox-sync", "main");
		const moved = git(up.dir, "rev-parse", "main");
		const before = git(behind, "rev-parse", "HEAD");
		const r = await checkMerge({ repo: behind, branch: "clash", head: clash });
		assert.ok(r.ok, JSON.stringify(r));
		assert.equal(r.baseHead, moved);
		assert.deepEqual(r.files, ["a.txt"]);
		// Only objects came over: no branch, HEAD where it was.
		assert.equal(git(behind, "for-each-ref", "refs/fox-check"), "");
		assert.throws(() =>
			git(behind, "rev-parse", "-q", "--verify", "refs/heads/clash"),
		);
		assert.equal(git(behind, "rev-parse", "HEAD"), before);
	});
});
