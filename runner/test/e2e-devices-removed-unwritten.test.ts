import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	assertNotListed,
	assertRefuses,
	breakDevicesFile,
	createSharedList,
	devicesTeardown,
	devicesWriteFailed,
	hasSharedList,
	markPaired,
	markPairedLongAgo,
	newBrowser,
	openSurvey,
	pairedBefore,
	removeDevice,
	standIn,
} from "./fixtures/devices.ts";
import { rrRunner, rrSetup, rrWorld } from "./fixtures/repo-runners.ts";

const RUNNERS = ["nova", "rho"];

before(() => rrSetup("fox-e2e-devices-removed-unwritten-", { web: true }));
afterEach(devicesTeardown);
after(closeBrowser);

test("[FOX-386 AC5] A removes B while no runner can write devices.json; C, whose runner keys do not say where they came from, presses Add from the runners: the devices to add are A and C, not B", async () => {
	const w = await rrWorld();
	const a = await newBrowser(w, "Browser A");
	const b = await standIn(w, "Browser B");
	const c = await newBrowser(w, "Browser C");
	for (const id of RUNNERS) {
		await pairedBefore(w, id, [a, b, c]);
		await rrRunner(w, id);
	}
	await markPaired(a);
	await markPairedLongAgo(c);
	await createSharedList(a, [a, b, c]);
	for (const id of RUNNERS) {
		await hasSharedList(w, id);
		await breakDevicesFile(w, id);
	}
	await removeDevice(a, b.name);
	await assertNotListed(a, b.name);
	for (const id of RUNNERS) {
		await devicesWriteFailed(w, id);
		await assertRefuses(id, b);
	}

	const { lines, text } = await openSurvey(c, "addFromRunners");
	assert.deepEqual(
		lines.map((l) => l.split(",")[0]).sort(),
		[a.name, c.name],
		`the devices to add: ${text}`,
	);
});
