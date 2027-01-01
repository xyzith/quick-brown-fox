import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	approveLab,
	assertAccepts,
	assertListed,
	assertNotListed,
	assertRefuses,
	confirmCreateList,
	createSharedList,
	devicesTeardown,
	markPaired,
	newBrowser,
	openAddFromRunners,
	pairAtTerminals,
	pairedBefore,
	removeDevice,
	signerStandIn,
} from "./fixtures/devices.ts";
import { rrRunner, rrSetup, rrWorld } from "./fixtures/repo-runners.ts";

const RUNNERS = ["nova", "rho"];

before(() => rrSetup("fox-e2e-devices-merge-", { web: true }));
afterEach(devicesTeardown);
after(closeBrowser);

async function removedButOnLab() {
	const w = await rrWorld();
	const a = await newBrowser(w, "Browser A");
	const b = await signerStandIn(w, "Browser B");
	for (const id of RUNNERS) {
		await pairedBefore(w, id, [a, b]);
		await rrRunner(w, id);
	}
	await markPaired(a);
	await createSharedList(a, [a, b]);
	await removeDevice(a, b.name);
	await assertNotListed(a, b.name);
	for (const id of RUNNERS) await assertRefuses(id, b);

	const c = await newBrowser(w, "Browser C");
	await pairAtTerminals(w, c, RUNNERS);
	const lab = await approveLab(w);
	const all = [...RUNNERS, lab];
	await pairedBefore(w, lab, [b, c]);
	await rrRunner(w, lab);
	await markPaired(c, all);
	await assertAccepts(lab, b);
	for (const id of all) await assertAccepts(id, c);
	return { b, c, all };
}

function assertNotAdded(
	{ adds, rest }: Awaited<ReturnType<typeof openAddFromRunners>>,
	name: string,
) {
	assert.deepEqual(
		adds.filter((d) => d.includes(name)),
		[],
		"the removed B is not among the devices to add",
	);
	assert.ok(rest.includes(name), `the dialog names B: ${rest}`);
	assert.ok(rest.includes("Lab"), `and the runner that still has it: ${rest}`);
}

test("[FOX-373 AC1] C adds itself from the runners while Lab still has the removed B: the list has C and not B, every runner takes C's commands and refuses B's", async () => {
	const { b, c, all } = await removedButOnLab();
	const said = await openAddFromRunners(c);
	await confirmCreateList(c);
	await assertListed(c, c.name);
	for (const id of all) await assertAccepts(id, c);
	for (const id of all) await assertRefuses(id, b);
	await assertNotListed(c, b.name);
	assertNotAdded(said, b.name);
});
