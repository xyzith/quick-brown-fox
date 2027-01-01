/**
 * FOX-325 end to end: the ticket keeps the hash of the commit its Accept
 * pushed, a cut-off Accept is taken up without a second squash, and closing a
 * session deletes only what the recorded hashes show to be merged. Real
 * ticket sessions of the fake claude hand in through their own CLI, on
 * worlds of `fixtures/finish-world.ts`.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, test } from "node:test";
import { AcceptCtl, CTL_DEPLOY } from "./fixtures/accept-ctl.ts";
import {
	commitAccept,
	commitFile,
	commitGone,
	commitHandIn,
	commitKept,
	commitOnUp,
	commitSession,
	commitSquashByHand,
	commitsOf,
} from "./fixtures/commit-hash.ts";
import {
	finishDevice,
	finishDone,
	finishMoveMain,
	finishRunner,
	finishRunnerProcess,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishUpMain,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { git, putFile, tamperTicket, waitFor } from "./fixtures/util.ts";

let ctl: AcceptCtl | undefined;

before(() => finishSetup("fox-e2e-commit-hash-"));
afterEach(async () => {
	await ctl?.end();
	ctl = undefined;
	await finishTeardown();
});

/** A world with NOVA up and the owner's device. */
async function hashWorld(o: Parameters<typeof finishWorld>[0] = {}) {
	const w = await finishWorld({ order: ["nova"], ...o });
	await finishRunner(w, "nova");
	return { w, d: await finishDevice(w) };
}

test("the base moved on at fox-sync after the squash: the ticket keeps the hash of the second squash, the one pushed [FOX-325 AC5]", async () => {
	ctl = await AcceptCtl.make();
	const { w, d } = await hashWorld({ seed: ctl.seed({ check: true }) });
	const s = await commitSession(w);
	await commitHandIn(s, "light the lamp");
	// The first squash is held in its check while the base moves on.
	await ctl.holdCheck();
	await d.accept(finishTicket(w, s.id));
	const c = ctl;
	await waitFor(async () => (await c.checks()).length === 1, "the check runs");
	const [first] = await ctl.checks();
	const moved = await finishMoveMain(w, "moved.txt", "moved\n");
	await ctl.releaseCheck();
	await finishDone(w, s.id);
	const { commit } = finishTicket(w, s.id);
	assert.equal(commit, finishUpMain(w));
	assert.equal(git(w.up, "rev-parse", "main~1"), moved);
	assert.notEqual(commit, first.head, "not the squash that was given up");
	assert.deepEqual(commitsOf(w, "lamp.txt"), [commit]);
});

test("the runner is killed once its squash is on fox-sync, before it said so, and the base moves on: Accept again adds no second squash and the ticket has the hash of the first [FOX-325 AC6]", async () => {
	const w = await finishWorld({ order: ["nova"] });
	const proc = await finishRunnerProcess(w, "nova");
	const d = await finishDevice(w);
	const s = await commitSession(w);
	await commitHandIn(s, "light the lamp");
	// The push of main has landed when this runs; the pusher waits for it.
	const landed = join(w.dir, "landed");
	const hold = join(w.dir, "hold");
	await writeFile(hold, "");
	git(w.up, "config", "core.hooksPath", join(w.up, "hooks"));
	await putFile(
		join(w.up, "hooks", "post-receive"),
		`#!/usr/bin/env bash
if grep -q refs/heads/main; then
	touch '${landed}'
	while [ -e '${hold}' ]; do sleep 0.05; done
fi
`,
		0o755,
	);
	await d.accept(finishTicket(w, s.id));
	await waitFor(() => existsSync(landed), "the squash is on fox-sync");
	const squash = finishUpMain(w);
	assert.equal(commitOnUp(w).title, "feat: light the lamp");
	proc.kill("SIGKILL");
	await waitFor(
		() => !w.relay.runnerState("nova").online,
		"the hub sees NOVA go",
	);
	await rm(join(w.up, "hooks", "post-receive"));
	await rm(hold);
	assert.equal(finishTicket(w, s.id).status, "review");
	const moved = await finishMoveMain(w, "moved.txt", "moved\n");

	await finishRunner(w, "nova");
	assert.equal(await commitAccept(s, d), squash);
	assert.equal(finishUpMain(w), moved, "nothing more was pushed");
	assert.deepEqual(commitsOf(w, "lamp.txt"), [squash]);
});

test("closing a session whose branch has commits that are not merged keeps its worktree and branch, before Accept and after it [FOX-325 AC8]", async () => {
	ctl = await AcceptCtl.make();
	const { w, d } = await hashWorld({
		seed: ctl.seed({ holdDeploys: true }),
		deploy: CTL_DEPLOY,
	});
	const s = await commitSession(w);
	const close = async () => {
		const ack = await d.command("session.close", { sessionId: s.sid });
		assert.ok(ack.ok, JSON.stringify(ack));
	};
	await commitHandIn(s, "light the lamp");
	await close();
	commitKept(s, "with nothing merged");
	// One commit more, made once the hand-in is merged and is being deployed.
	await d.accept(finishTicket(w, s.id));
	const c = ctl;
	await waitFor(async () => (await c.deploys()).length === 1, "deploying");
	const late = await commitFile(s, "late.txt", "A late thought");
	await ctl.endDeploy(s.id);
	await finishDone(w, s.id);
	await waitFor(
		() => w.logs.nova.filter((l) => l.startsWith(`close ${s.sid}: `))[1],
		"Accept closed the session",
	);
	await close();
	commitKept(s, "with a commit the Accept did not merge");
	assert.equal(git(w.clones.nova, "rev-parse", s.branch), late);
});

test("the runner cannot get the ticket's hash from the hub: closing the session keeps the merged worktree and branch, and deletes them once the hub answers [FOX-325 AC8]", async () => {
	const { w, d } = await hashWorld();
	const s = await commitSession(w);
	const head = await commitHandIn(s, "light the lamp");
	// Accepted without this runner knowing: only the hub has the hash.
	const commit = commitSquashByHand(
		s,
		head,
		"feat: light the lamp\n\nThe lamp gives light",
	);
	tamperTicket(join(w.dir, "hub.db"), s.id, (t) =>
		Object.assign(t, {
			status: "done",
			commit,
			squashes: [{ commit, head }],
		}),
	);
	assert.equal(finishTicket(w, s.id).commit, commit);
	const onTicket = w.relay.onTicket;
	w.relay.onTicket = () => {
		throw new Error("the hub is out of order");
	};
	await d.command("session.close", { sessionId: s.sid });
	commitKept(s, "while the hub gives no answer");
	w.relay.onTicket = onTicket;
	await d.command("session.close", { sessionId: s.sid });
	await commitGone(s);
});
