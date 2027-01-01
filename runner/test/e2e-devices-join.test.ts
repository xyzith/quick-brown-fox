import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { generateSigningKey } from "@fox/shared";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	approveJoin,
	assertAccepts,
	assertListed,
	assertRefuses,
	confirmCode,
	createSharedList,
	devicesTeardown,
	joinCode,
	joined,
	markPaired,
	newBrowser,
	pairedBefore,
	requestJoin,
	swapKeyFor,
	waitingCode,
} from "./fixtures/devices.ts";
import {
	type RrWorld,
	rrRunner,
	rrSetup,
	rrStop,
	rrWorld,
} from "./fixtures/repo-runners.ts";

const RUNNERS = ["nova", "rho"] as const;

before(() => rrSetup("fox-e2e-devices-join-", { web: true }));
afterEach(devicesTeardown);
after(closeBrowser);

async function listOfA(w: RrWorld) {
	const a = await newBrowser(w, "Browser A");
	for (const id of RUNNERS) {
		await pairedBefore(w, id, [a]);
		await rrRunner(w, id);
	}
	await markPaired(a);
	for (const id of RUNNERS) await assertAccepts(id, a);
	return a;
}

test("[FOX-345 AC1] a new browser asks to join, both browsers show the same 16-character code, and once A approves it both runners take its commands without fox-runner pair", async () => {
	const w = await rrWorld();
	const a = await listOfA(w);
	const b = await newBrowser(w, "Browser B");
	for (const id of RUNNERS) await assertRefuses(id, b);
	await createSharedList(a, [a]);

	await requestJoin(b);
	const code = await joinCode(b);
	assert.equal(code.length, 16, `B's code: ${code}`);
	assert.equal(await waitingCode(a, b.name), code, "A shows B's code");
	for (const id of RUNNERS) await assertRefuses(id, b);

	await approveJoin(a, b.name);
	for (const id of RUNNERS) await assertAccepts(id, b);
	await confirmCode(b);
	await joined(b);
	await assertListed(b, a.name);
	for (const id of RUNNERS) await assertAccepts(id, a);
});

test("[FOX-345 AC4] while a runner is offline A approves B and B approves C: back online it takes commands of both without pairing", async () => {
	const w = await rrWorld();
	const a = await listOfA(w);
	const b = await newBrowser(w, "Browser B");
	const c = await newBrowser(w, "Browser C");
	for (const x of [b, c]) await assertRefuses("rho", x);
	await createSharedList(a, [a]);
	await rrStop(w, "rho");

	await requestJoin(b);
	assert.equal(await waitingCode(a, b.name), await joinCode(b));
	await confirmCode(b);
	await approveJoin(a, b.name);
	await joined(b);
	await requestJoin(c);
	assert.equal(await waitingCode(b, c.name), await joinCode(c));
	await approveJoin(b, c.name);
	for (const x of [b, c]) await assertAccepts("nova", x);

	await rrRunner(w, "rho");
	for (const x of [a, b, c]) await assertAccepts("rho", x);
});

test("[FOX-345 AC9] the hub hands A another key in place of B's: A shows another code than B", async () => {
	const w = await rrWorld();
	const a = await listOfA(w);
	const b = await newBrowser(w, "Browser B");
	await createSharedList(a, [a]);
	await requestJoin(b);
	const code = await joinCode(b);
	assert.equal(await waitingCode(a, b.name), code, "an honest hub: one code");

	const told = await swapKeyFor(a, b, await generateSigningKey());
	await a.page.reload();
	const shown = await waitingCode(a, b.name);
	assert.ok(told.swapped > 0, "A was told the other key");
	assert.equal(shown.length, 16, `A's code: ${shown}`);
	assert.notEqual(shown, code);
	assert.equal(await joinCode(b), code, "B still shows its own code");
});
