import { after, afterEach, before, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	approveJoin,
	approveLab,
	assertAccepts,
	assertListed,
	assertRefuses,
	confirmCode,
	confirmCreateList,
	createSharedList,
	devicesTeardown,
	markPaired,
	newBrowser,
	openCreateList,
	openDevices,
	pairedBefore,
	pairOnCard,
	removeDevice,
	requestJoin,
	standIn,
} from "./fixtures/devices.ts";
import { rrRunner, rrSetup, rrWorld } from "./fixtures/repo-runners.ts";

const RUNNERS = ["nova", "rho"] as const;

before(() => rrSetup("fox-e2e-devices-runners-", { web: true }));
afterEach(devicesTeardown);
after(closeBrowser);

test("[FOX-345 AC2] a new runner paired with B only takes A's commands too, with no other pairing and no restart", async () => {
	const w = await rrWorld();
	const a = await newBrowser(w, "Browser A");
	const b = await newBrowser(w, "Browser B");
	for (const id of RUNNERS) {
		await pairedBefore(w, id, [a, b]);
		await rrRunner(w, id);
	}
	for (const x of [a, b]) await markPaired(x);
	await createSharedList(a, [a, b]);

	const lab = await approveLab(w);
	await rrRunner(w, lab);
	for (const x of [a, b]) await assertRefuses(lab, x);
	await pairOnCard(w, b, lab);
	await assertAccepts(lab, b);
	await assertAccepts(lab, a);
});

test("[FOX-345 AC10] A signs the first shared list of what each runner knew: A, B and C are in it and both runners take commands of all three", async () => {
	const w = await rrWorld();
	const a = await newBrowser(w, "Browser A");
	const b = await standIn(w, "Browser B");
	const c = await standIn(w, "Browser C");
	await pairedBefore(w, "nova", [a, b]);
	await pairedBefore(w, "rho", [a, c]);
	for (const id of RUNNERS) await rrRunner(w, id);
	await markPaired(a);
	for (const id of RUNNERS) await assertAccepts(id, a);
	await assertAccepts("nova", b);
	await assertAccepts("rho", c);
	await assertRefuses("nova", c);
	await assertRefuses("rho", b);

	await openCreateList(a, [a.name, b.name, c.name]);
	await assertRefuses("nova", c);
	await confirmCreateList(a);
	for (const x of [a, b, c]) {
		await assertListed(a, x.name);
		for (const id of RUNNERS) await assertAccepts(id, x);
	}
});

test("[FOX-345 AC3] a runner first paired with C, before C was on the list, follows the list once C joined: it takes B's commands, and refuses C after B removes it", async () => {
	const w = await rrWorld();
	const b = await newBrowser(w, "Browser B");
	const c = await newBrowser(w, "Browser C");
	for (const id of RUNNERS) {
		await pairedBefore(w, id, [b]);
		await rrRunner(w, id);
	}
	await markPaired(b);
	await createSharedList(b, [b]);
	const lab = await approveLab(w);
	await pairedBefore(w, lab, [c]);
	await rrRunner(w, lab);
	await markPaired(c);
	await assertAccepts(lab, c);
	await assertRefuses(lab, b);

	await openDevices(c);
	await requestJoin(c);
	await confirmCode(c);
	await approveJoin(b, c.name);
	await assertAccepts(lab, b);
	await removeDevice(b, c.name);
	for (const id of [...RUNNERS, lab]) await assertRefuses(id, c);
	await assertAccepts(lab, b);
});
