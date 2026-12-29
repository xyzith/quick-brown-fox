/**
 * FOX-232 in headless Chromium: the repo selects of a concept, New chat and
 * New ticket keep the picked repo when the hub's repo list changes. Each
 * test its own hub with four listed repos and one runner the page is paired
 * with (`fixtures/repo-world.ts`).
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Locator, Page } from "playwright";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	CONCEPT_STEP,
	conceptAdd,
	conceptsTab,
	openConcept,
} from "./fixtures/concepts.ts";
import { NEW_REPO_OPTION } from "./fixtures/repo-create.ts";
import {
	type RepoWorld,
	repoAdded,
	repoPage,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoWorld,
} from "./fixtures/repo-world.ts";
import {
	button,
	reloadTickets,
	ticketList,
	ticketNew,
} from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

/** The listed repos in the order the selects offer them (by name). */
const [FIRST, SECOND, THIRD, LAST] = ["alpha", "beta", "gamma", "omega"];
const NAMES = [FIRST, SECOND, THIRD, LAST];
const pathOf = (name: string) => `work/${name}`;

before(async () => {
	await repoSetup("fox-e2e-concept-repo-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

/** The four repos with clones, a runner, a paired page, concepts A, B and C. */
async function conceptWorld() {
	const w = await repoWorld({ clone: NAMES.map(pathOf) });
	for (const name of NAMES)
		await repoAdded(w, { name, path: pathOf(name), url: w.up });
	await repoRunner(w);
	const page = await repoPage(w);
	const a = await conceptAdd(w.http, "Concept A", "text of a");
	const b = await conceptAdd(w.http, "Concept B", "text of b");
	const c = await conceptAdd(w.http, "Concept C", "text of c");
	return { w, page, a, b, c };
}

const conceptRepo = (page: Page) => conceptsTab(page).getByLabel("Repo");

/** `select` offers `names` in this order (「New repo…」 aside). */
const offers = (select: Locator, names: readonly string[]) =>
	waitFor(
		async () =>
			(await select.locator("option").allTextContents())
				.filter((t) => t !== NEW_REPO_OPTION)
				.join() === names.join(),
		`the select offers ${names.join(", ")}`,
		CONCEPT_STEP,
	);

/** The text of the option `select` shows. */
const chosen = (select: Locator) =>
	select.evaluate((s) => (s as HTMLSelectElement).selectedOptions[0]?.text);

/** Picks `name` the way the owner does, nothing else pressed. */
async function pick(select: Locator, name: string) {
	await select.selectOption({ label: name }, { timeout: CONCEPT_STEP });
	assert.equal(await chosen(select), name, "just picked");
}

async function pickOnConcept(
	page: Page,
	c: Parameters<typeof openConcept>[1],
	repo: string,
) {
	await openConcept(page, c);
	await offers(conceptRepo(page), NAMES);
	await pick(conceptRepo(page), repo);
}

/** Tickets tab → + New ticket; its Repo select. */
async function openNewTicket(page: Page) {
	await reloadTickets(page);
	await button(ticketList(page), "+ New ticket").click();
	return ticketNew(page).getByLabel("Repo");
}

/** Chat tab → + New chat; its Directory select. */
async function openNewChat(page: Page) {
	await page
		.locator("nav.tabs")
		.getByRole("link", { name: "Chat", exact: true })
		.click();
	const chat = page.locator("fox-app main > fox-chat");
	await button(chat, "+ New chat").click();
	return chat.locator("section.pane.new").getByLabel("Directory");
}

const FORMS = [
	{ form: "New ticket", open: openNewTicket },
	{ form: "New chat", open: openNewChat },
];

/** Marks the page; the returned check fails once it was loaded again. */
async function samePage(page: Page) {
	await page.evaluate(() => {
		document.documentElement.dataset.samePage = "yes";
	});
	return async () =>
		assert.equal(
			await page.evaluate(() => document.documentElement.dataset.samePage),
			"yes",
			"the page was never reloaded",
		);
}

/**
 * With `picked` chosen in `select`, the hub's list grows twice, by a last
 * and by a first entry; the page offers each and still shows `picked`.
 */
async function keepsOverUpdates(w: RepoWorld, select: Locator, picked: string) {
	const check = await samePage(select.page());
	await offers(select, NAMES);
	for (const [name, names] of [
		["zeta", [...NAMES, "zeta"]],
		["aardvark", ["aardvark", ...NAMES, "zeta"]],
	] as const) {
		await repoAdded(w, { name, path: pathOf(name), url: w.up });
		await offers(select, names);
		assert.equal(await chosen(select), picked, `after ${name} was listed`);
	}
	await check();
}

describe("the picked repo when the hub's repo list changes (FOX-232)", () => {
	test("a concept's page keeps the picked repo [FOX-232 AC4]", async () => {
		const { w, page, a } = await conceptWorld();
		await pickOnConcept(page, a, SECOND);
		await keepsOverUpdates(w, conceptRepo(page), SECOND);
	});

	for (const { form, open } of FORMS)
		test(`the open ${form} form keeps the picked repo [FOX-232 AC4]`, async () => {
			const { w, page } = await conceptWorld();
			const select = await open(page);
			await pick(select, SECOND);
			await keepsOverUpdates(w, select, SECOND);
		});
});
