import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { generateSigningKey } from "@fox/shared";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	approveLab,
	assertAccepts,
	assertRefuses,
	assertStillRefuses,
	createSharedList,
	devicesTeardown,
	devicesText,
	LyingHub,
	markPaired,
	newBrowser,
	pairedBefore,
	pairOnCard,
	removeDevice,
	sendForgedList,
	sendOldList,
	standIn,
} from "./fixtures/devices.ts";
import { rrRunner, rrSetup, rrStop, rrWorld } from "./fixtures/repo-runners.ts";

before(() => rrSetup("fox-e2e-devices-hostile-", { web: true }));
afterEach(devicesTeardown);
after(closeBrowser);

async function world() {
	const w = await rrWorld();
	const a = await newBrowser(w, "Browser A");
	const b = await standIn(w, "Browser B");
	const c = await standIn(w, "Browser C");
	const all = [a, b, c];
	const link = await LyingHub.start(w, a);
	for (const id of ["nova", "rho"]) await pairedBefore(w, id, all);
	await rrRunner(w, "nova", { hubUrl: link.hubUrl });
	await rrRunner(w, "rho");
	await markPaired(a);
	await createSharedList(a, all);
	await link.lastListWith(a);
	for (const x of all) await assertAccepts("nova", x);
	return { w, a, b, c, link };
}

test("[FOX-345 AC6] after B's removal the hub sends the old list with B again: the runner still refuses B, also after a restart", async () => {
	const { w, a, b, c, link } = await world();
	const old = await link.lastListWith(b);
	await removeDevice(a, b.name);
	await assertRefuses("nova", b);

	await sendOldList(link, old, "nova", a);
	await assertStillRefuses("nova", b);

	link.onlyKnows(old);
	await rrStop(w, "nova");
	await rrRunner(w, "nova", { hubUrl: link.hubUrl });
	await assertAccepts("nova", a);
	assert.ok(link.oldSent > 0, "the restarted runner was sent the old list");
	await assertStillRefuses("nova", b);
	await assertAccepts("nova", c);
});

test("[FOX-345 AC7] a new runner pairs with A while the hub gives it the old list with B: it refuses B, and takes the true list later", async () => {
	const { w, a, b, c, link } = await world();
	const old = await link.lastListWith(b);
	await removeDevice(a, b.name);
	await assertRefuses("nova", b);

	const lab = await approveLab(w);
	const lie = await LyingHub.start(w, a);
	lie.onlyKnows(old);
	await rrRunner(w, lab, { hubUrl: lie.hubUrl });
	await pairOnCard(w, a, lab);
	await assertAccepts(lab, a);
	await sendOldList(lie, old, lab, a);
	assert.ok(lie.oldSent > 0, "the hub answered with the old list too");
	await assertStillRefuses(lab, b);

	lie.onlyKnows(undefined);
	lie.cut();
	await assertAccepts(lab, c);
	await assertRefuses(lab, b);
});

for (const [how, what] of [
	["signed", "signed by a key the runner does not know"],
	["altered", "altered after it was signed"],
] as const)
	test(`[FOX-345 AC8] a newer list ${what}: the runner does not take it, devices.json stays as it was`, async () => {
		const { w, a, c, link } = await world();
		const key = await generateSigningKey();
		const stranger = await standIn(w, "Stranger", key);
		await assertRefuses("nova", stranger);
		const before = await devicesText(w, "nova");

		await sendForgedList(link, how, key, "nova", a);
		await assertStillRefuses("nova", stranger);
		assert.equal(await devicesText(w, "nova"), before);

		await removeDevice(a, c.name);
		await assertRefuses("nova", c);
		assert.notEqual(await devicesText(w, "nova"), before, "a true one is");
	});
