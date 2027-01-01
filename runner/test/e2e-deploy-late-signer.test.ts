import assert from "node:assert/strict";
import { afterEach, before, test } from "node:test";
import { controlSocket } from "../src/paths.ts";
import {
	DO_REPO,
	doAnswer,
	doEvil,
	doHandIn,
	doJob,
	doNoted,
	doRefused,
	doSettings,
	doTip,
} from "./fixtures/deploy-on.ts";
import {
	assertAccepts,
	devicesTeardown,
	pairClient,
	pairedBefore,
	standIn,
} from "./fixtures/devices.ts";
import {
	type RrWorld,
	rrDevice,
	rrRunner,
	rrSetup,
	rrWorld,
} from "./fixtures/repo-runners.ts";
import { repoTamper } from "./fixtures/repo-world.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

before(() => rrSetup("fox-e2e-deploy-late-signer-"));
afterEach(devicesTeardown);

const settingsRead = (w: RrWorld) =>
	w.ops.filter(
		(o) => o.op === "repo" && o.from === "rho" && o.args.name === DO_REPO,
	).length;

test("[FOX-386 AC4] Rho got B's new repo settings before it knew B, and B then paired at Rho's terminal; handed B's old settings, Rho refuses them as older than ones it has seen and the old script does not run", async () => {
	const w = await rrWorld();
	const a = await standIn(w, "Browser A");
	await pairedBefore(w, "rho", [a]);
	for (const id of ["nova", "rho"]) await rrRunner(w, id);
	const b = await rrDevice(w);
	const { id } = await doHandIn(w, "nova", "left");
	const old = doEvil(w);
	await doSettings(w, "rho", old.script);
	const first = w.repos.get(DO_REPO);
	assert.ok(first?.config);
	await sleep(300);

	const before = settingsRead(w);
	await doSettings(w, "rho");
	const renewed = w.repos.get(DO_REPO)?.config;
	assert.ok(renewed && renewed.ts > first.config.ts, "signed later");
	await waitFor(() => settingsRead(w) > before, "rho reads the new settings");
	await assertAccepts("rho", a);
	await sleep(300);
	assert.equal(
		await doNoted(w, "rho"),
		undefined,
		"rho does not know their signer",
	);

	await pairClient(b, "Browser B", "rho", controlSocket(w.paths.rho));
	const end = performance.now() + 3000;
	while ((await doNoted(w, "rho")) !== renewed.ts && performance.now() < end)
		await sleep(50);

	repoTamper(w, DO_REPO, {
		deploy: first.deploy,
		config: JSON.stringify(first.config),
	});
	const job = doJob(w, "rho", "nova", id, doTip(w));
	const { text } = await doAnswer(w, "rho", job);
	assert.equal(old.ran(), false, `the old deploy script did not run: ${text}`);
	await doRefused(w, "rho", job);
	assert.match(text ?? "", /older than ones this runner has seen/);
});
