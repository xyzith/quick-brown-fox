/**
 * FOX-347 end to end, a hub that lies: a runner handed a deploy runs only
 * the script the owner signed, only when the signature names it, only for a
 * commit already on fox-sync's base. The test plays the hub's part by
 * sending the frame itself (fixtures/deploy-on.ts).
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, test } from "node:test";
import {
	DO_REPO,
	doAnswer,
	doDone,
	doEvil,
	doHandIn,
	doJob,
	doMoveBase,
	doRefused,
	doRuns,
	doSays,
	doSettings,
	doStarts,
	doTamper,
	doTip,
	doWorld,
} from "./fixtures/deploy-on.ts";
import {
	type RrWorld,
	rrRunner,
	rrSetup,
	rrStop,
	rrTeardown,
	rrTicket,
} from "./fixtures/repo-runners.ts";
import { repoTamper } from "./fixtures/repo-world.ts";
import { waitFor } from "./fixtures/util.ts";

before(() => rrSetup("fox-e2e-deploy-on-guard-"));
afterEach(rrTeardown);

/** The same frame with honest settings and an accepted commit does run on Rho. */
async function honestRuns(w: RrWorld, ticket: number, commit: string) {
	const a = await doAnswer(w, "rho", doJob(w, "rho", "nova", ticket, commit));
	assert.equal(a.ok, true, JSON.stringify(a));
	assert.deepEqual(await doStarts(w), [
		{ ev: "start", ticket, on: "rho", head: doTip(w) },
	]);
}

test("the owner signed Deploy on Rho and the hub hands the deploy to NOVA: NOVA refuses, nothing runs; Rho takes the same one [FOX-347 AC8]", async () => {
	const { w } = await doWorld("rho");
	const { id } = await doHandIn(w, "nova", "left");
	await doRefused(w, "nova", doJob(w, "nova", "rho", id, doTip(w)));
	await honestRuns(w, id, doTip(w));
});

test("the hub changes the signed deploy script: Rho refuses, neither script runs; with the honest settings back it deploys [FOX-347 AC8]", async () => {
	const { w } = await doWorld("rho");
	const { id } = await doHandIn(w, "nova", "left");
	const evil = doEvil(w);
	const restore = await doTamper(w, { deploy: evil.script });
	await doRefused(w, "rho", doJob(w, "rho", "nova", id, doTip(w)));
	assert.equal(evil.ran(), false, "the hub's script did not run");
	restore();
	await honestRuns(w, id, doTip(w));
});

test("the owner signed Deploy on NOVA and the hub changes it to Rho: Rho refuses, nothing runs; signed for Rho it deploys [FOX-347 AC8]", async () => {
	const { w } = await doWorld("nova");
	const { id } = await doHandIn(w, "nova", "left");
	await doTamper(w, { deployOn: "rho" });
	await doRefused(w, "rho", doJob(w, "rho", "nova", id, doTip(w)));
	await doSettings(w, "rho");
	await honestRuns(w, id, doTip(w));
});

test("the hub takes the signed Deploy on away before an Accept on NOVA: NOVA refuses to deploy, the ticket stays in review [FOX-347 AC8]", async () => {
	const { w, d } = await doWorld("rho");
	const { id } = await doHandIn(w, "nova", "left");
	await doTamper(w, { deployOn: null });
	await d.accept(rrTicket(w, id));
	await doSays(w, id, /signature/);
	assert.equal(rrTicket(w, id).status, "review");
	assert.deepEqual(await doRuns(w), []);
});

test("the hub asks Rho for a hand-in nobody accepted, or a commit fox-sync has not: Rho refuses, nothing runs; an older commit on the base deploys the base's newest [FOX-347 AC9]", async () => {
	const { w } = await doWorld("rho");
	const { id, head } = await doHandIn(w, "nova", "left");
	await doRefused(w, "rho", doJob(w, "rho", "nova", id, head));
	await doRefused(w, "rho", doJob(w, "rho", "nova", id, "f".repeat(40)));
	const older = doTip(w);
	assert.notEqual(await doMoveBase(w, "newer"), older);
	await honestRuns(w, id, older);
});

test("Rho restarts after a deploy and is asked for the same one again: it gives the outcome it kept, the script does not run twice [FOX-347 AC6]", async () => {
	const { w } = await doWorld("rho");
	const { id } = await doHandIn(w, "nova", "left");
	const commit = doTip(w);
	const job = doJob(w, "rho", "nova", id, commit);
	assert.equal((await doAnswer(w, "rho", job)).ok, true);
	await rrStop(w, "rho");
	await rrRunner(w, "rho");
	w.ops.length = 0;
	doJob(w, "rho", "nova", id, commit, job);
	assert.equal((await doAnswer(w, "rho", job)).ok, true);
	assert.equal((await doStarts(w)).length, 1, "the script ran once");
});

test("the hub tells NOVA that it is Rho and hands it Rho's deploy: NOVA knows itself by its key and refuses [FOX-347 AC8]", async () => {
	const { w } = await doWorld("rho");
	const { id } = await doHandIn(w, "nova", "left");
	const nova = w.live.nova;
	assert.ok(nova);
	Object.defineProperty(nova, "id", { get: () => "rho" });
	await doRefused(w, "nova", doJob(w, "nova", "rho", id, doTip(w)));
	await honestRuns(w, id, doTip(w));
});

test("the hub brings back settings the owner has replaced: Rho has seen newer ones and refuses, also after a restart [FOX-347 AC8]", async () => {
	const { w } = await doWorld("rho");
	const { id } = await doHandIn(w, "nova", "left");
	const old = w.repos.get(DO_REPO);
	assert.ok(old?.config);
	await doSettings(w, "rho", "exit 0\n");
	const first = await doAnswer(w, "rho", doJob(w, "rho", "nova", id, doTip(w)));
	assert.equal(first.ok, true);
	repoTamper(w, DO_REPO, {
		deploy: old.deploy ?? "",
		config: JSON.stringify(old.config),
	});
	await rrStop(w, "rho");
	await rrRunner(w, "rho");
	const job = doJob(w, "rho", "nova", id, doTip(w));
	await doRefused(w, "rho", job);
	assert.match((await doAnswer(w, "rho", job)).text ?? "", /older/);
});

test("the hub brings back settings from before Deploy on was set, before an Accept on NOVA: NOVA has seen newer ones and deploys nothing itself; with the newest back, Accept deploys on Rho [FOX-347 AC8]", async () => {
	const { w, d } = await doWorld();
	const { id } = await doHandIn(w, "nova", "left");
	const old = w.repos.get(DO_REPO);
	await doSettings(w, "rho");
	const now = w.repos.get(DO_REPO);
	assert.ok(old?.config && now?.config);
	const ts = now.config.ts;
	const seen = join(w.paths.nova.stateDir, "deploys", "signed.json");
	await waitFor(
		async () =>
			JSON.parse(await readFile(seen, "utf8").catch(() => "{}"))[DO_REPO] ===
			ts,
		"NOVA noted the new settings",
	);
	repoTamper(w, DO_REPO, { config: JSON.stringify(old.config) });
	await d.accept(rrTicket(w, id));
	await doSays(w, id, /older than ones this runner has seen/);
	assert.equal(rrTicket(w, id).status, "review");
	assert.deepEqual(await doRuns(w), []);
	repoTamper(w, DO_REPO, { config: JSON.stringify(now.config) });
	await d.accept(rrTicket(w, id));
	await doDone(w, id);
	assert.deepEqual(
		(await doStarts(w)).map((r) => r.on),
		["rho"],
	);
});
