import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page } from "playwright";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	reposTab,
	reposToast,
	reposToastSays,
} from "./fixtures/repo-create.ts";
import {
	type RepoWorld,
	repoAdded,
	repoListed,
	repoPage,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { button } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

const APP = { name: "demo-app", path: "work/demo-app" };
const gitUrl = (who: string) => `https://git.example.invalid/${who}/demo.git`;
const script = (tag: string) => `echo deploy-${tag}`;

interface Settings {
	url: string;
	deploy: string;
	deployOn: string;
}
const FIRST: Settings = {
	url: gitUrl("first"),
	deploy: script("first"),
	deployOn: "",
};
const FROM_B: Settings = {
	url: gitUrl("from-b"),
	deploy: script("from-b"),
	deployOn: "nova",
};
const TYPED_BY_A = gitUrl("from-a");

const CHANGED_ELSEWHERE =
	/(updated|changed|saved|modified)\b[^.;)]{0,40}\b(elsewhere|another|other)\b/i;
const RELOAD = /\b(reload|refresh)\b/i;

const field = (page: Page, label: string) =>
	reposTab(page).getByLabel(label, { exact: true });
const deployOn = (page: Page) =>
	reposTab(page).getByRole("combobox", { name: "Deploy on" });

async function inBoxes(page: Page): Promise<Settings> {
	return {
		url: await field(page, "Git URL").inputValue(),
		deploy: await field(page, "Deploy script").inputValue(),
		deployOn: await deployOn(page).inputValue(),
	};
}

async function onHub(w: RepoWorld): Promise<Settings> {
	const r = await repoListed(w, APP.name);
	assert.ok(r, "the repo is listed");
	const { url = "", deploy = "", deployOn = "" } = r;
	return { url, deploy, deployOn };
}

async function boxesShow(page: Page, want: Settings) {
	await waitFor(
		async () => (await field(page, "Git URL").inputValue()) !== "",
		"the boxes are filled",
	);
	assert.deepEqual(await inBoxes(page), want);
}

async function settingsPage(w: RepoWorld) {
	const page = await repoPage(w);
	await page.goto(`/admin#/repos/${APP.name}`);
	await boxesShow(page, FIRST);
	return page;
}

const listReloaded = (page: Page, holds: string) =>
	page.waitForResponse(
		async (r) =>
			r.request().method() === "GET" &&
			new URL(r.url()).pathname === "/admin/api/repos" &&
			(await r.text()).includes(holds),
	);

async function pressSave(page: Page) {
	const answered = page.waitForResponse(
		(r) =>
			r.request().method() === "PUT" &&
			new URL(r.url()).pathname === `/admin/api/repos/${APP.name}`,
	);
	await button(reposTab(page), "Save").click();
	await (await answered).finished();
}

async function firstWorld() {
	const w = await repoWorld();
	await repoAdded(w, { ...APP, url: FIRST.url, deploy: FIRST.deploy });
	await repoRunner(w);
	return w;
}

async function bSavedWhileAWasOpen(w: RepoWorld) {
	const a = await settingsPage(w);
	const b = await settingsPage(w);
	const aReloadedList = listReloaded(a, FROM_B.deploy);
	await field(b, "Git URL").fill(FROM_B.url);
	await field(b, "Deploy script").fill(FROM_B.deploy);
	await deployOn(b).selectOption(FROM_B.deployOn);
	await pressSave(b);
	assert.deepEqual(await onHub(w), FROM_B, "B's save is stored");
	await (await aReloadedList).finished();
	return a;
}

describe("saving a repo's settings from a page that holds old ones (FOX-387)", () => {
	before(() => repoSetup("fox-e2e-repo-stale-save-", { web: true }));
	afterEach(repoTeardown);
	after(closeBrowser);

	test("B saved the settings while A's page was open: A's Save changes nothing on the hub, A's page says so and keeps what was typed [FOX-387 AC1]", async () => {
		const w = await firstWorld();
		const a = await bSavedWhileAWasOpen(w);
		assert.deepEqual(
			await inBoxes(a),
			FIRST,
			"the open page keeps its own values",
		);
		const refusal = reposToast(a).filter({ hasText: CHANGED_ELSEWHERE });
		assert.equal(await refusal.count(), 0);

		await field(a, "Git URL").fill(TYPED_BY_A);
		await pressSave(a);

		assert.deepEqual(await onHub(w), FROM_B, "the hub keeps what B saved");
		assert.match(await reposToastSays(a, CHANGED_ELSEWHERE), RELOAD);
		assert.deepEqual(await inBoxes(a), { ...FIRST, url: TYPED_BY_A });
	});
});
