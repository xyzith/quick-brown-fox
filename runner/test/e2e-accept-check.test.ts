/**
 * FOX-214 end to end, the check before the push: a repo's committed
 * .fox/accept-check runs on the squashed commit, in a temporary
 * worktree outside the runner's checkout (after .fox/worktree-setup),
 * and its failure takes the squash off again: nothing pushed, nothing
 * deployed. Each test its own world (fixtures/finish-world.ts) whose
 * scripts note where and on which commit they ran (fixtures/accept-ctl.ts).
 */
import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { sep } from "node:path";
import { afterEach, before, test } from "node:test";
import {
	AcceptCtl,
	acceptFailures,
	CHECK_SAYS,
	CTL_DEPLOY,
} from "./fixtures/accept-ctl.ts";
import {
	type FinishWorld,
	finishDevice,
	finishDone,
	finishHandIn,
	finishHandInAgain,
	finishHolds,
	finishHubReboot,
	finishMoveMain,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishUpMain,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { git, sleep, waitFor } from "./fixtures/util.ts";

let ctl: AcceptCtl | undefined;

before(() => finishSetup("fox-e2e-accept-check-"));

afterEach(async () => {
	await ctl?.end();
	ctl = undefined;
	await finishTeardown();
});

/** A world seeded with the scripts `o` asks for, NOVA up and a device. */
async function checkWorld(o: { setup?: boolean; check?: boolean }) {
	const c = await AcceptCtl.make();
	ctl = c;
	const w = await finishWorld({ seed: c.seed(o), deploy: CTL_DEPLOY });
	await finishRunner(w, "nova");
	return { w, c, d: await finishDevice(w) };
}

/** A hand-in on NOVA titled `Add <file>`. */
const handIn = (w: FinishWorld, file: string, text = `${file}\n`) =>
	finishHandIn(w, "nova", `Add ${file}`, file, text);

/** The runner's own main brought up to fox-sync's, so an Accept has nothing to sync; that commit. */
function catchUp(w: FinishWorld) {
	const dir = w.clones.nova;
	git(dir, "fetch", "-q", "fox-sync");
	git(dir, "merge", "-q", "--ff-only", "fox-sync/main");
	const at = localMain(w);
	assert.equal(at, finishUpMain(w));
	return at;
}

const localMain = (w: FinishWorld) => git(w.clones.nova, "rev-parse", "main");
const filesOnMain = (w: FinishWorld) =>
	git(w.up, "ls-tree", "--name-only", "main").split("\n");

/** The ticket's Accept failed note; a ticket that got done instead fails at once. */
const failedNote = (w: FinishWorld, id: number) =>
	waitFor(() => {
		assert.notEqual(
			finishTicket(w, id).status,
			"done",
			"the Accept should have failed before its push, but the ticket is done",
		);
		return acceptFailures(w, id)[0];
	}, `an Accept failed note on ${id}`);

/** No temporary worktree is left: none on git's list, none of `paths` on disk. */
async function worktreesGone(w: FinishWorld, paths: string[]) {
	assert.ok(paths.length > 0, "a temporary worktree was used");
	const listed = () =>
		git(w.clones.nova, "worktree", "list", "--porcelain")
			.split("\n")
			.filter((l) => l.startsWith("worktree "));
	await waitFor(
		() => listed().length === 1 && paths.every((p) => !existsSync(p)),
		"the temporary worktree is removed",
	);
}

/** `path` is not the runner's checkout, nor in it. */
function outsideCheckout(w: FinishWorld, path: string) {
	const top = realpathSync(w.clones.nova);
	assert.ok(
		path !== top && !path.startsWith(top + sep),
		`${path} is outside the checkout ${top}`,
	);
}

/** Both mains at `base`, the checkout clean on main, no deploy, the ticket in review with its branch still there. */
async function nothingMerged(
	w: FinishWorld,
	c: AcceptCtl,
	t: { id: number; branch: string; head: string },
	base: string,
) {
	assert.equal(finishUpMain(w), base, "fox-sync's main is where it was");
	assert.equal(localMain(w), base, "the runner's main is where it was");
	assert.equal(git(w.clones.nova, "symbolic-ref", "--short", "HEAD"), "main");
	assert.equal(git(w.clones.nova, "status", "--porcelain"), "");
	assert.equal(
		git(w.up, "rev-parse", t.branch),
		t.head,
		"the hand-in is still there to accept again",
	);
	await finishHolds(
		async () =>
			finishTicket(w, t.id).status === "review" &&
			!(await c.deploys()).includes(t.id),
		"in review, not deployed",
	);
}

test("the hand-in merges cleanly but accept-check fails on the merged result: both mains stay, no deploy, the ticket stays in review with the check's output [FOX-214 AC5]", async () => {
	const { w, c, d } = await checkWorld({ setup: true, check: true });
	const left = await handIn(w, "left.txt");
	await finishMoveMain(w, "right.txt", "right\n");
	const base = catchUp(w);
	await d.accept(finishTicket(w, left.id));
	const note = await failedNote(w, left.id);
	for (const line of CHECK_SAYS) assert.ok(note.includes(line), note);
	await nothingMerged(w, c, left, base);
	const checks = await c.checks();
	assert.equal(checks.length, 1);
	const [run] = checks;
	assert.ok(run);
	assert.equal(
		git(w.clones.nova, "rev-parse", `${run.head}^`),
		base,
		"it ran on the squash on top of main",
	);
	assert.equal(run.installed, true, "worktree-setup ran there first");
	assert.deepEqual(await c.setups(), [run.cwd]);
	outsideCheckout(w, run.cwd);
	await worktreesGone(w, [run.cwd]);
});

test("an accept-check only the ticket's own branch brings counts already: it runs and its failure stops the push [FOX-214 AC5]", async () => {
	const { w, c, d } = await checkWorld({});
	const base = catchUp(w);
	const t = await handIn(
		w,
		".fox/accept-check",
		c.checkScript('echo "the new check says no"\nexit 4'),
	);
	await d.accept(finishTicket(w, t.id));
	const note = await failedNote(w, t.id);
	assert.ok(note.includes("the new check says no"), note);
	await nothingMerged(w, c, t, base);
	await worktreesGone(
		w,
		(await c.checks()).map((r) => r.cwd),
	);
});

test("right after an Accept failed its check, another ticket of the repo that passes is merged, pushed, deployed and done, without the failed one's work on main [FOX-214 AC6]", async () => {
	const { w, c, d } = await checkWorld({ setup: true, check: true });
	const left = await handIn(w, "left.txt");
	const fine = await handIn(w, "fine.txt");
	await finishMoveMain(w, "right.txt", "right\n");
	const base = catchUp(w);
	await d.accept(finishTicket(w, left.id));
	await failedNote(w, left.id);
	await d.accept(finishTicket(w, fine.id));
	await finishDone(w, fine.id);
	assert.equal(finishTicket(w, left.id).status, "review");
	assert.deepEqual(await c.deploys(), [fine.id]);
	const files = filesOnMain(w);
	assert.ok(files.includes("fine.txt") && files.includes("right.txt"));
	assert.ok(!files.includes("left.txt"), "nothing of the failed one");
	assert.equal(git(w.up, "rev-parse", "main^"), base, "one commit on top");
	assert.equal(localMain(w), finishUpMain(w));
	const checks = await c.checks();
	assert.equal(checks.length, 2);
	assert.equal(checks[1]?.head, finishUpMain(w), "what was checked is pushed");
	for (const r of checks) {
		assert.equal(r.installed, true, "worktree-setup ran there first");
		outsideCheckout(w, r.cwd);
	}
	const cwds = checks.map((r) => r.cwd);
	assert.deepEqual(await c.setups(), cwds);
	await worktreesGone(w, cwds);
});

/**
 * Accepts left.txt and, while its first check (which passes) runs, moves
 * fox-sync's main by a commit writing `file`: the push after it is refused.
 */
async function racedAccept(file: string) {
	const made = await checkWorld({ setup: true, check: true });
	const { w, c, d } = made;
	const left = await handIn(w, "left.txt");
	const base = catchUp(w);
	await c.holdCheck();
	await d.accept(finishTicket(w, left.id));
	await waitFor(async () => {
		assert.notEqual(
			finishTicket(w, left.id).status,
			"done",
			"the ticket is done without a check",
		);
		return (await c.checks()).length === 1;
	}, "the first check runs");
	assert.equal(finishUpMain(w), base, "nothing is pushed before the check");
	const moved = await finishMoveMain(w, file, `${file}\n`);
	await c.releaseCheck();
	return { ...made, left, base, moved };
}

/** Two checks: the squash on `base`, then the new one on `moved`. */
async function checkedTwice(
	w: FinishWorld,
	c: AcceptCtl,
	base: string,
	moved: string,
) {
	const checks = await c.checks();
	assert.deepEqual(
		checks.map((r) => git(w.clones.nova, "rev-parse", `${r.head}^`)),
		[base, moved],
		"checked on the old main, then again on the new one",
	);
	await worktreesGone(
		w,
		checks.map((r) => r.cwd),
	);
	return checks;
}

test("main moves on after the check passed: the new squash is checked again, and when that fails nothing is pushed [FOX-214 AC7]", async () => {
	const { w, c, left, base, moved } = await racedAccept("right.txt");
	const note = await failedNote(w, left.id);
	for (const line of CHECK_SAYS) assert.ok(note.includes(line), note);
	await nothingMerged(w, c, left, moved);
	assert.ok(!filesOnMain(w).includes("left.txt"));
	await checkedTwice(w, c, base, moved);
});

test("main moves on after the check passed: the new squash is checked again, and when that passes that very commit is pushed and deployed [FOX-214 AC7]", async () => {
	const { w, c, left, base, moved } = await racedAccept("other.txt");
	await finishDone(w, left.id);
	const checks = await checkedTwice(w, c, base, moved);
	assert.equal(finishUpMain(w), checks[1]?.head);
	assert.deepEqual(await c.deploys(), [left.id]);
});

test("a repo without accept-check: merged, pushed, deployed and done as before, its worktree-setup not run [FOX-214 AC8]", async () => {
	const { w, c, d } = await checkWorld({ setup: true });
	const left = await handIn(w, "left.txt");
	const right = await finishMoveMain(w, "right.txt", "right\n");
	await d.accept(finishTicket(w, left.id));
	await finishDone(w, left.id);
	assert.equal(git(w.up, "rev-parse", "main^"), right);
	assert.ok(filesOnMain(w).includes("left.txt"));
	assert.equal(localMain(w), finishUpMain(w));
	assert.deepEqual(await c.deploys(), [left.id]);
	assert.deepEqual(await c.setups(), []);
});

test("the merged worktree-setup fails: accept-check does not run, both mains stay, no deploy, the ticket stays in review with the setup's output, and the temporary worktree is gone [FOX-214 AC9]", async () => {
	const { w, c, d } = await checkWorld({ setup: true, check: true });
	const base = catchUp(w);
	const t = await handIn(
		w,
		".fox/worktree-setup",
		c.setupScript(
			'echo "setup: cannot install"\necho "setup: gave up" >&2\nexit 7',
		),
	);
	await d.accept(finishTicket(w, t.id));
	const note = await failedNote(w, t.id);
	assert.ok(note.includes("setup: cannot install"), note);
	assert.ok(note.includes("setup: gave up"), note);
	await nothingMerged(w, c, t, base);
	assert.deepEqual(await c.checks(), [], "accept-check did not run");
	const setups = await c.setups();
	assert.equal(setups.length, 1);
	for (const p of setups) outsideCheckout(w, p);
	await worktreesGone(w, setups);
});

test("the hub goes away during the check and is still away when it passes: the Accept waits for it before the push, then deploys and is done [FOX-214 AC2]", async () => {
	const { w, c, d } = await checkWorld({ check: true });
	const t = await handIn(w, "left.txt");
	await c.holdCheck();
	await d.accept(finishTicket(w, t.id));
	await waitFor(async () => (await c.checks()).length === 1, "the check runs");
	const before = finishUpMain(w);
	await finishHubReboot(w, async () => {
		await c.releaseCheck();
		await sleep(3000);
		assert.equal(finishUpMain(w), before, "not pushed while it is away");
	});
	await finishDone(w, t.id, 40_000);
	assert.deepEqual(await c.deploys(), [t.id]);
	for (const e of w.tickets.events(t.id))
		assert.doesNotMatch(e.text, /hub not connected|Accept failed/i);
});

test("the runner is stopped during the check: the squash is not pushed even though the check passes (FOX-214)", async () => {
	const { w, c, d } = await checkWorld({ check: true });
	const t = await handIn(w, "left.txt");
	const base = catchUp(w);
	await c.holdCheck();
	await d.accept(finishTicket(w, t.id));
	await waitFor(async () => (await c.checks()).length === 1, "the check runs");
	const paths = (await c.checks()).map((r) => r.cwd);
	await w.live.nova?.stop();
	await c.releaseCheck();
	await worktreesGone(w, paths);
	await nothingMerged(w, c, t, base);
});

test("sent back and handed in again during the check: the squash that was checked is not pushed, and the new hand-in stays (FOX-214)", async () => {
	const { w, c, d } = await checkWorld({ check: true });
	const t = await handIn(w, "left.txt");
	const base = catchUp(w);
	await c.holdCheck();
	await d.accept(finishTicket(w, t.id));
	await waitFor(async () => (await c.checks()).length === 1, "the check runs");
	const head = await finishHandInAgain(w, "nova", t, "more.txt");
	await c.releaseCheck();
	assert.match(await failedNote(w, t.id), /handed in again during the check/);
	await nothingMerged(w, c, { ...t, head }, base);
});
