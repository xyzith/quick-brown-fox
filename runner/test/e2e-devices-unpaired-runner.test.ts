import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	approveLab,
	assertAccepts,
	assertListed,
	assertNotListed,
	assertRefuses,
	claimsList,
	closeSurvey,
	confirmCreateList,
	createSharedList,
	devicesTeardown,
	devicesText,
	hasSharedList,
	markPaired,
	newBrowser,
	openSurvey,
	pairAtTerminals,
	pairedBefore,
	standIn,
} from "./fixtures/devices.ts";
import { rrApi, rrRunner, rrSetup, rrWorld } from "./fixtures/repo-runners.ts";

const RUNNERS = ["nova", "rho"];

before(() => rrSetup("fox-e2e-devices-unpaired-runner-", { web: true }));
afterEach(devicesTeardown);
after(closeBrowser);

async function pairedWithA() {
	const w = await rrWorld();
	const a = await newBrowser(w, "Browser A");
	const stranger = await standIn(w, "Stranger");
	for (const id of RUNNERS) {
		await pairedBefore(w, id, [a]);
		await rrRunner(w, id);
	}
	await markPaired(a);
	return { w, a, stranger };
}

async function labCopiesTheList() {
	const { w, a, stranger } = await pairedWithA();
	await createSharedList(a, [a]);
	for (const id of RUNNERS) await hasSharedList(w, id);
	const c = await newBrowser(w, "Browser C");
	await pairAtTerminals(w, c, RUNNERS);
	const lab = await approveLab(w);
	const list = JSON.parse(await devicesText(w, "nova"));
	assert.equal(list.version, 1);
	await claimsList(w, lab, list, [a, c, stranger]);
	await rrRunner(w, lab);
	await assertAccepts(lab, c);
	return { w, a, c, stranger, lab };
}

function assertLabBlocks({
	lines,
	buttons,
	text,
}: Awaited<ReturnType<typeof openSurvey>>) {
	assert.deepEqual(
		lines.filter((l) => l.includes("Stranger")),
		[],
		`Stranger is not among the devices to add: ${text}`,
	);
	assert.deepEqual(lines, ["Lab: pair it with this browser first"], text);
	assert.deepEqual(buttons, ["Close"], `nothing to confirm: ${text}`);
}

test("[FOX-386 AC1] Lab, never paired with C, claims the shared list's version and digest with Stranger on it: C's Add from the runners names Lab as to be paired first, adds no Stranger and offers no list to sign", async () => {
	const { c } = await labCopiesTheList();
	assertLabBlocks(await openSurvey(c, "addFromRunners"));
});

test("[FOX-386 AC2] there is no shared list and Lab, never paired with A, claims a version 1 without a digest holding A and Stranger: A's Create shared list names Lab as to be paired first, adds no Stranger and offers no list to sign", async () => {
	const { w, a, stranger } = await pairedWithA();
	const lab = await approveLab(w);
	await claimsList(w, lab, { version: 1, digest: null }, [a, stranger]);
	await rrRunner(w, lab);
	await assertAccepts(lab, a);
	assertLabBlocks(await openSurvey(a, "create"));
});

test("[FOX-386 AC3] C cannot sign a list because of Lab; once the owner revoked Lab, C adds itself from the runners: the list has A and C and no Stranger, nova and rho take C's commands and refuse Stranger's", async () => {
	const { w, a, c, stranger, lab } = await labCopiesTheList();
	assertLabBlocks(await openSurvey(c, "addFromRunners"));
	await closeSurvey(c);

	const { pub } = await loadOrCreateRunnerKey(w.paths[lab].configDir);
	const r = await rrApi(w, "DELETE", `/runners/${encodeURIComponent(pub)}`);
	assert.equal(r.status, 200, r.text);
	await c.page
		.locator(`article.runner-card[data-runner="${lab}"]`)
		.waitFor({ state: "detached" });

	await openSurvey(c, "addFromRunners");
	await confirmCreateList(c);
	for (const b of [a, c]) await assertListed(c, b.name);
	await assertNotListed(c, stranger.name);
	for (const id of RUNNERS) {
		await assertAccepts(id, c);
		await assertRefuses(id, stranger);
	}
});
