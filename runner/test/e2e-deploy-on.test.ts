/**
 * FOX-347 end to end: Accept on the runner the ticket ran on (NOVA), the
 * deploy on the runner the repo's signed "Deploy on" names (Rho). Each test
 * its own hub and two runners (fixtures/deploy-on.ts).
 */
import assert from "node:assert/strict";
import { afterEach, before, test } from "node:test";
import { signEnvelope } from "@fox/shared";
import {
	DO_LAST,
	DO_REPO,
	doClone,
	doDone,
	doHandIn,
	doHold,
	doRelease,
	doRuns,
	doSave,
	doSays,
	doScript,
	doStarted,
	doStarts,
	doSubjects,
	doTexts,
	doTip,
	doTitle,
	doWorld,
} from "./fixtures/deploy-on.ts";
import { finishHolds } from "./fixtures/finish-world.ts";
import {
	type RrWorld,
	rrDeviceKey,
	rrPath,
	rrReboot,
	rrRunner,
	rrSetup,
	rrStop,
	rrTeardown,
	rrTicket,
} from "./fixtures/repo-runners.ts";
import { git, sleep, waitFor } from "./fixtures/util.ts";

let world: RrWorld | undefined;

before(() => rrSetup("fox-e2e-deploy-on-"));
afterEach(async () => {
	// Nothing a failed test held outlives it.
	if (world) await doRelease(world);
	world = undefined;
	await rrTeardown();
});

async function start(...o: Parameters<typeof doWorld>) {
	const r = await doWorld(...o);
	world = r.w;
	return r;
}

/** Which runners made a squash. */
const squashedOn = (w: RrWorld) =>
	w.ops.filter((o) => o.op === "squash").map((o) => o.from);

test("Deploy on Rho, the ticket ran on NOVA: NOVA merges and pushes, the script runs once and only on Rho, at a checkout with the commit; done [FOX-347 AC2]", async () => {
	const { w, d } = await start("rho");
	const { id } = await doHandIn(w, "nova", "left");
	await d.accept(rrTicket(w, id));
	await doDone(w, id);
	assert.deepEqual(squashedOn(w), ["nova"]);
	assert.equal(doSubjects(w)[0], doTitle("left"));
	assert.equal(git(doClone(w, "nova"), "rev-parse", "main"), doTip(w));
	assert.deepEqual(await doStarts(w), [
		{ ev: "start", ticket: id, on: "rho", head: doTip(w) },
	]);
	assert.match(doTexts(w, id), /deployed/);
});

test("settings signed before Deploy on existed: Accept deploys on the runner the ticket ran on, no Save needed; done [FOX-347 AC3]", async () => {
	const { w, d } = await start();
	// The five fields an old page signed, spelled out.
	await doSave(
		w,
		await signEnvelope(rrDeviceKey(), "repo.config", {
			v: 1,
			name: DO_REPO,
			url: w.ups[DO_REPO],
			path: rrPath(DO_REPO),
			deploy: doScript(w),
		}),
	);
	const { id } = await doHandIn(w, "nova", "left");
	await d.accept(rrTicket(w, id));
	await doDone(w, id);
	assert.deepEqual(await doStarts(w), [
		{ ev: "start", ticket: id, on: "nova", head: doTip(w) },
	]);
});

test("Rho offline: merged and pushed, deployed nowhere, still in review saying Rho is offline; Rho back deploys nothing by itself, Accept again only deploys, on Rho; done [FOX-347 AC4]", async () => {
	const { w, d } = await start("rho");
	await rrStop(w, "rho");
	const { id } = await doHandIn(w, "nova", "left");
	const before = doSubjects(w);
	await d.accept(rrTicket(w, id));
	const text = await doSays(w, id, /offline/i);
	assert.match(text, /Rho/);
	assert.equal(rrTicket(w, id).status, "review");
	assert.deepEqual(doSubjects(w), [doTitle("left"), ...before]);
	assert.deepEqual(await doRuns(w), []);

	const tip = doTip(w);
	await rrRunner(w, "rho");
	await waitFor(() => d.isOnline("rho"), "the device sees Rho back");
	await finishHolds(
		async () =>
			(await doRuns(w)).length === 0 && rrTicket(w, id).status === "review",
		"nothing is deployed before the owner presses again",
		1500,
	);
	await d.accept(rrTicket(w, id));
	await doDone(w, id);
	assert.equal(doTip(w), tip, "no second commit on the base");
	assert.deepEqual(await doStarts(w), [
		{ ev: "start", ticket: id, on: "rho", head: tip },
	]);
});

test("Rho is only away for a moment when it is asked, as after a deploy that restarted it: one Accept waits for it and deploys there; done [FOX-347 AC2]", async () => {
	const { w, d } = await start("rho");
	await rrStop(w, "rho");
	const { id } = await doHandIn(w, "nova", "left");
	const old = doTip(w);
	await d.accept(rrTicket(w, id));
	await waitFor(() => doTip(w) !== old, "merged and pushed");
	await rrRunner(w, "rho");
	await doDone(w, id);
	assert.deepEqual(await doStarts(w), [
		{ ev: "start", ticket: id, on: "rho", head: doTip(w) },
	]);
});

test("the script fails on Rho: still in review, saying it failed on Rho, the exit code and the script's last output [FOX-347 AC5]", async () => {
	const { w, d } = await start("rho", 7);
	const { id } = await doHandIn(w, "nova", "left");
	await d.accept(rrTicket(w, id));
	const text = await doSays(w, id, new RegExp(DO_LAST));
	assert.match(text, /Rho/);
	assert.match(text, /exit (code )?7\b/);
	assert.equal(rrTicket(w, id).status, "review");
	assert.deepEqual(
		(await doStarts(w)).map((r) => r.on),
		["rho"],
	);
});

/** Accept a ticket of NOVA's whose deploy on Rho is held; its id. */
async function deployHeld() {
	const { w, d } = await start("rho");
	const { id } = await doHandIn(w, "nova", "left");
	await doHold(w);
	await d.accept(rrTicket(w, id));
	assert.equal((await doStarted(w)).on, "rho");
	return { w, id };
}

/** Done after the reboot, the script run once, on Rho, and never again. */
async function doneOnce(w: RrWorld, id: number) {
	await doDone(w, id, 60_000);
	await finishHolds(
		async () => (await doStarts(w)).length === 1,
		"the script ran once",
		1500,
	);
	assert.deepEqual(
		(await doRuns(w)).map((r) => [r.ev, r.on]),
		[
			["start", "rho"],
			["end", "rho"],
		],
	);
}

test("the hub restarts during Rho's deploy, which ends after the hub is back: done, the script ran once [FOX-347 AC6]", async () => {
	const { w, id } = await deployHeld();
	await rrReboot(w);
	for (const r of ["nova", "rho"] as const)
		await waitFor(
			() => w.relay.runnerState(r).online,
			`${r} is back at the new hub`,
			60_000,
		);
	// Long enough for a deploy asked for again to show.
	await finishHolds(
		async () =>
			(await doStarts(w)).length === 1 && rrTicket(w, id).status === "review",
		"one deploy, still running",
		1500,
	);
	await doRelease(w);
	await doneOnce(w, id);
});

test("Rho's deploy ends while the hub is down: done once the hub is back, the script ran once [FOX-347 AC6]", async () => {
	const { w, id } = await deployHeld();
	await rrReboot(w, async () => {
		await doRelease(w);
		await waitFor(
			async () => (await doRuns(w)).some((r) => r.ev === "end"),
			"the deploy ends while the hub is down",
		);
		// Its exit reaches Rho's runner before the hub is back.
		await sleep(500);
	});
	await doneOnce(w, id);
});

for (const [first, second] of [
	["nova", "rho"],
	["rho", "nova"],
] as const)
	test(`two tickets of one repo accepted in a row, the first from ${first}, the second from ${second}: Rho deploys twice, never at once, the last time with both commits [FOX-347 AC7]`, async () => {
		const { w, d } = await start("rho");
		const one = await doHandIn(w, first, "one");
		const two = await doHandIn(w, second, "two");
		await doHold(w);
		await d.accept(rrTicket(w, one.id));
		await d.accept(rrTicket(w, two.id));
		await doStarted(w);
		await finishHolds(
			async () => (await doStarts(w)).length === 1,
			"no second deploy while one runs",
			3000,
		);
		await doRelease(w);
		await doDone(w, one.id, 60_000);
		await doDone(w, two.id, 60_000);
		const runs = await doRuns(w);
		assert.deepEqual(
			runs.map((r) => [r.ev, r.on]),
			[
				["start", "rho"],
				["end", "rho"],
				["start", "rho"],
				["end", "rho"],
			],
		);
		assert.deepEqual(
			new Set(runs.map((r) => r.ticket)),
			new Set([one.id, two.id]),
		);
		const last = doSubjects(w, runs[3].head);
		assert.ok(last.includes(doTitle("one")), "the first ticket's commit");
		assert.ok(last.includes(doTitle("two")), "the second ticket's commit");
	});
