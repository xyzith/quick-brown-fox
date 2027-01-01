import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	assertAccepts,
	assertListed,
	assertNamesSigned,
	assertNotListed,
	assertRefuses,
	cloneAfresh,
	confirmRemove,
	createSharedList,
	devicesTeardown,
	markPaired,
	newBrowser,
	openRemove,
	pairedBefore,
	removeDevice,
	saveRepoAgain,
	signerStandIn,
} from "./fixtures/devices.ts";
import {
	rrReady,
	rrRunner,
	rrSetup,
	rrStop,
	rrTicket,
	rrWorld,
} from "./fixtures/repo-runners.ts";

const RUNNERS = ["nova", "rho"] as const;
const REPO = "win-app";

before(() => rrSetup("fox-e2e-devices-remove-", { web: true }));
afterEach(devicesTeardown);
after(closeBrowser);

async function world() {
	const w = await rrWorld();
	const a = await newBrowser(w, "Browser A");
	const b = await signerStandIn(w, "Browser B");
	for (const id of RUNNERS) {
		await pairedBefore(w, id, [a, b]);
		await rrRunner(w, id);
	}
	await markPaired(a);
	for (const id of RUNNERS) for (const x of [a, b]) await assertAccepts(id, x);
	return { w, a, b };
}

test("[FOX-345 AC3] A removes B: B leaves the page's device list, both runners refuse its next commands and still take A's", async () => {
	const { a, b } = await world();
	await createSharedList(a, [a, b]);
	for (const id of RUNNERS) await assertAccepts(id, b);

	await removeDevice(a, b.name);
	await assertNotListed(a, b.name);
	for (const id of RUNNERS) {
		await assertRefuses(id, b);
		await assertAccepts(id, a);
	}
	await a.page.reload();
	await assertNotListed(a, b.name);
});

test("[FOX-345 AC5] B is removed while a runner is offline: back online it refuses B", async () => {
	const { w, a, b } = await world();
	await createSharedList(a, [a, b]);
	await assertAccepts("rho", b);
	await rrStop(w, "rho");

	await removeDevice(a, b.name);
	await assertRefuses("nova", b);
	await rrRunner(w, "rho");
	await assertRefuses("rho", b);
	await assertAccepts("rho", a);
});

test("[FOX-345 AC11] removing B first lists the repo and the ready ticket B signed; once confirmed the runner drops B's repo settings until A saves them again", async () => {
	const { w, a, b } = await world();
	for (const id of RUNNERS) {
		const off = await b.ask(id, "runner.autostart", { on: false });
		assert.ok(off.ok, `auto-start off on ${id}: ${off.error}`);
	}
	const ticket = await rrReady(w, "a red door", REPO);
	const signed = await cloneAfresh(w, a, "nova", REPO);
	assert.ok(signed.ok, `B's settings are taken before: ${signed.error}`);
	await createSharedList(a, [a, b]);

	const said = await openRemove(a, b.name);
	assertNamesSigned(said, REPO, ticket);
	assert.equal(rrTicket(w, ticket).status, "ready");
	await assertAccepts("nova", b);

	await confirmRemove(a);
	await assertNotListed(a, b.name);
	await assertRefuses("nova", b);
	const dropped = await cloneAfresh(w, a, "nova", REPO);
	assert.equal(dropped.ok, false, "B's settings are not taken any more");
	assert.match(dropped.error ?? "", new RegExp(`Clone refused for ${REPO}`));

	await saveRepoAgain(a, REPO);
	const again = await cloneAfresh(w, a, "nova", REPO);
	assert.ok(again.ok, `A's settings are taken: ${again.error}`);
	await assertListed(a, a.name);
});
