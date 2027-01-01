import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, before, test } from "node:test";
import {
	type DeviceListBody,
	deviceListDigest,
	generateSigningKey,
	signDeviceList,
	signRepoConfig,
} from "@fox/shared";
import { readJson } from "../src/store.ts";
import {
	DO_REPO,
	doAnswer,
	doEvil,
	doHandIn,
	doJob,
	doRefused,
	doSave,
	doScript,
	doSettings,
	doTip,
} from "./fixtures/deploy-on.ts";
import {
	assertAccepts,
	devicesTeardown,
	devicesText,
	pairedBefore,
	signerStandIn,
	standIn,
	type TestBrowser,
} from "./fixtures/devices.ts";
import {
	type RrWorld,
	rrApi,
	rrDeviceKey,
	rrRunner,
	rrSetup,
	rrStop,
	rrWorld,
} from "./fixtures/repo-runners.ts";
import { repoTamper } from "./fixtures/repo-world.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

/** Enough that taking them in outlasts reading the repo's settings. */
const VERSIONS_WHILE_AWAY = 200;

before(() => rrSetup("fox-e2e-deploy-old-settings-"));
afterEach(devicesTeardown);

async function postList(
	w: RrWorld,
	devices: TestBrowser[],
	last?: DeviceListBody,
) {
	const list = await signDeviceList(rrDeviceKey(), {
		version: (last?.version ?? 0) + 1,
		prev: last ? await deviceListDigest(last) : null,
		devices: devices.map(({ pub, name }) => ({
			pub,
			name,
			pairedAt: "2026-01-01T00:00:00.000Z",
		})),
	});
	const r = await rrApi(w, "POST", "/devices", { list });
	assert.equal(r.status, 200, `post list ${list.body.version}: ${r.text}`);
	return list.body;
}

const noted = async (w: RrWorld) =>
	(
		await readJson<Record<string, number>>(
			join(w.paths.rho.stateDir, "deploys", "signed.json"),
		)
	)?.[DO_REPO];

test("[FOX-373 AC2] while Rho was offline A approved B and B signed the repo settings again; back online, Rho is handed A's old ones: it refuses them as older than ones it has seen and the old script does not run", async () => {
	const w = await rrWorld();
	const a = await signerStandIn(w, "Browser A");
	const bKey = await generateSigningKey();
	const b = await standIn(w, "Browser B", bKey);
	const old = doEvil(w);
	for (const id of ["nova", "rho"]) {
		await pairedBefore(w, id, [a]);
		await rrRunner(w, id);
	}
	let list = await postList(w, [a]);
	await waitFor(
		async () => JSON.parse(await devicesText(w, "rho")).version === 1,
		"rho has the shared list",
	);
	await doSettings(w, "rho", old.script);
	const { id } = await doHandIn(w, "nova", "left");
	const first = w.repos.get(DO_REPO);
	assert.ok(first?.config);
	await waitFor(
		async () => (await noted(w)) === first.config?.ts,
		"rho noted A's settings",
	);
	await rrStop(w, "rho");

	for (let n = 0; n < VERSIONS_WHILE_AWAY; n++)
		list = await postList(w, [a, b], list);
	const renewed = await signRepoConfig(bKey, {
		...first.config.body,
		deploy: doScript(w),
	});
	await doSave(w, renewed);
	await rrRunner(w, "rho");
	await assertAccepts("rho", b);
	const end = performance.now() + 3000;
	while ((await noted(w)) !== renewed.ts && performance.now() < end)
		await sleep(50);

	repoTamper(w, DO_REPO, {
		deploy: first.deploy ?? "",
		config: JSON.stringify(first.config),
	});
	const job = doJob(w, "rho", "nova", id, doTip(w));
	await doRefused(w, "rho", job);
	assert.equal(old.ran(), false, "the old deploy script did not run");
	const { text } = await doAnswer(w, "rho", job);
	assert.match(text ?? "", /older than ones this runner has seen/);
});
