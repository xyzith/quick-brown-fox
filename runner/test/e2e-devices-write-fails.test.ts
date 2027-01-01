import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	assertAccepts,
	assertNotListed,
	assertRefuses,
	assertStillRefuses,
	breakDevicesFile,
	createSharedList,
	devicesTeardown,
	devicesText,
	devicesWriteFailed,
	LyingHub,
	markPaired,
	newBrowser,
	pairedBefore,
	removeDevice,
	signerStandIn,
} from "./fixtures/devices.ts";
import { rrRunner, rrSetup, rrStop, rrWorld } from "./fixtures/repo-runners.ts";
import { waitFor } from "./fixtures/util.ts";

before(() => rrSetup("fox-e2e-devices-write-fails-", { web: true }));
afterEach(devicesTeardown);
after(closeBrowser);

async function removedWhileRhoCannotWrite() {
	const w = await rrWorld();
	const a = await newBrowser(w, "Browser A");
	const b = await signerStandIn(w, "Browser B");
	const link = await LyingHub.start(w, a);
	for (const id of ["nova", "rho"]) await pairedBefore(w, id, [a, b]);
	await rrRunner(w, "nova");
	await rrRunner(w, "rho", { hubUrl: link.hubUrl });
	await markPaired(a);
	await createSharedList(a, [a, b]);
	await waitFor(
		async () => (await devicesText(w, "rho")).includes('"version"'),
		"rho has the shared list",
	);
	for (const x of [a, b]) await assertAccepts("rho", x);

	const repair = await breakDevicesFile(w, "rho");
	await removeDevice(a, b.name);
	await assertNotListed(a, b.name);
	await waitFor(
		() => !link.lists.at(-1)?.includes(b.pub),
		"the hub sends rho the list without B",
	);
	await devicesWriteFailed(w, "rho");
	return { w, a, b, link, repair };
}

test("[FOX-373 AC3] A removes B while Rho cannot write devices.json: Rho refuses B's commands all the same and still takes A's", async () => {
	const { a, b } = await removedWhileRhoCannotWrite();
	await assertRefuses("rho", b);
	await assertAccepts("rho", a);
});

test("[FOX-373 AC4] Rho could not write the list without B; once it can and is back at the hub, devices.json is the newest list, and after a restart it still refuses B and takes A", async () => {
	const { w, a, b, link, repair } = await removedWhileRhoCannotWrite();
	const { version } = JSON.parse(link.lists.at(-1) ?? "").list.body;
	await repair();
	assert.ok((await devicesText(w, "rho")).includes(b.pub), "the old file");
	link.cut();
	await waitFor(
		async () => JSON.parse(await devicesText(w, "rho")).version === version,
		"devices.json becomes the newest list",
		10_000,
	);
	const text = await devicesText(w, "rho");
	assert.ok(!text.includes(b.pub), "without B");
	assert.ok(text.includes(a.pub), "with A");
	await rrStop(w, "rho");
	await rrRunner(w, "rho", { hubUrl: link.hubUrl });
	await assertStillRefuses("rho", b);
	await assertAccepts("rho", a);
});
