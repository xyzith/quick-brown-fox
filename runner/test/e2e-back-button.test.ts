/**
 * FOX-273 in headless Chromium: the back buttons of the panes show only the
 * chevron-left icon, named 「List」 by aria-label and tooltip, and still go
 * back to their tab's list. One hub with one runner the page is paired with
 * (`fixtures/repo-world.ts`), shared by the tests; each starts from a
 * reloaded page and finds the button by its role and name.
 */

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Locator, Page } from "playwright";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	type ConceptDoc,
	conceptAdd,
	conceptRow,
	conceptShown,
} from "./fixtures/concepts.ts";
import {
	type RepoWorld,
	repoAdded,
	repoDevice,
	repoPage,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoWorld,
} from "./fixtures/repo-world.ts";
import {
	button,
	ticketDetail,
	ticketForm,
	ticketHead,
	ticketList,
	ticketNew,
	ticketRow,
} from "./fixtures/tickets-ui.ts";

const PHONE = { width: 390, height: 800 };
const DESKTOP = { width: 1400, height: 900 };
const APP = { name: "demo-app", path: "work/demo-app" };
const STEP = { timeout: 5000 };

let w: RepoWorld;
let page: Page;
let sessionId: string;
let ticket: number;
let longTicket: number;
let concept: ConceptDoc;

const draft = (title: string) =>
	w.tickets.create(
		{
			title,
			repo: APP.name,
			story: "As the owner I want a way back.",
			acceptance: ["Given a pane, When back is pressed, Then the list shows"],
		},
		"user",
	).id;

before(async () => {
	await repoSetup("fox-e2e-back-button-", { web: true });
	w = await repoWorld({ clone: [APP.path] });
	await repoAdded(w, { ...APP, url: w.up });
	await repoRunner(w);
	const device = await repoDevice(w);
	({ sessionId } = await device.request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: APP.path, prompt: "hello" }));
	ticket = draft("Short title");
	longTicket = draft("A very long ticket title that never ends ".repeat(4));
	concept = await conceptAdd(w.http, "Garden planner", "Beds.\n");
	page = await repoPage(w);
});
after(async () => {
	await page?.context().close();
	await repoTeardown();
	await closeBrowser();
});

const main = () => page.locator("fox-app main");
const sessionRow = () =>
	main().locator(`button.session[data-session="${sessionId}"]`);
const repoCard = () => main().locator(`[data-repo="${APP.name}"]`);

/** The list of `tab` on a freshly loaded page of `size`. */
async function start(tab: string, size: typeof PHONE) {
	await page.setViewportSize(size);
	await page.goto(`${w.http}/admin#/${tab}`);
	await page.reload();
	await page.locator("nav.tabs").waitFor(STEP);
}

async function openDetail(id: number) {
	await ticketRow(page, id).click(STEP);
	await ticketHead(page, id).waitFor(STEP);
}

async function openRepo() {
	await repoCard().click(STEP);
	await main().getByLabel("Git URL", { exact: true }).waitFor(STEP);
}

/** The one shown button named 「List」. */
async function backButton(): Promise<Locator> {
	const back = button(main(), "List");
	await back.waitFor(STEP);
	return back;
}

/** Icon only, named 「List」; pressing it shows `row`, the tab's list, and leaves the pane. */
async function assertBack(row: Locator) {
	const back = await backButton();
	const got = await back.evaluate((b) => ({
		text: b.textContent?.trim(),
		label: b.getAttribute("aria-label"),
		title: b.getAttribute("title"),
		icons: [...b.querySelectorAll("svg")].map((s) => ({
			name: s.querySelector("use")?.getAttribute("href")?.split("#")[1],
			shown: s.getBoundingClientRect().width > 0,
		})),
	}));
	assert.deepEqual(got, {
		text: "",
		label: "List",
		title: "List",
		icons: [{ name: "chevron-left", shown: true }],
	});
	await back.click(STEP);
	await row.waitFor(STEP);
	await back.waitFor({ state: "hidden", ...STEP });
}

/** Each pane at 390px: its tab, how to open it, and a row of the list behind it. */
const PLACES: [string, string, () => Promise<void>, () => Locator][] = [
	[
		"chat",
		"chat",
		async () => {
			await sessionRow().click(STEP);
			await main().locator("section.pane.chat").waitFor(STEP);
		},
		sessionRow,
	],
	[
		"New chat form",
		"chat",
		async () => {
			await button(main(), "+ New chat").click(STEP);
			await main().locator("section.pane.new").waitFor(STEP);
		},
		sessionRow,
	],
	[
		"ticket detail",
		"tickets",
		() => openDetail(ticket),
		() => ticketRow(page, ticket),
	],
	[
		"new ticket page",
		"tickets",
		async () => {
			await button(ticketList(page), "+ New ticket").click(STEP);
			await ticketNew(page).waitFor(STEP);
		},
		() => ticketRow(page, ticket),
	],
	[
		"ticket edit form",
		"tickets",
		async () => {
			await openDetail(ticket);
			await button(ticketDetail(page), "Edit").click(STEP);
			// Filled in: the 「Loading…」 form before it has a back button of its own.
			await ticketForm(page).locator('input[name="title"]').waitFor(STEP);
		},
		() => ticketRow(page, ticket),
	],
	[
		"concept detail",
		"concepts",
		async () => {
			await conceptRow(page, concept.title).click(STEP);
			await conceptShown(page, concept.title);
		},
		() => conceptRow(page, concept.title),
	],
	["Repos detail", "repos", openRepo, repoCard],
];

describe("back buttons show only the arrow (FOX-273)", () => {
	for (const [name, tab, open, row] of PLACES)
		test(`390px, ${name}: the back button is chevron-left only, named List by aria-label and tooltip, and goes back to the list [FOX-273 AC1]`, async () => {
			await start(tab, PHONE);
			await open();
			await assertBack(row());
		});

	test("390px, a ticket with a very long title: the back button is no taller than a one-line small button and the page does not scroll sideways [FOX-273 AC2]", async () => {
		await start("tickets", PHONE);
		await openDetail(longTicket);
		const back = await backButton();
		const m = await back.evaluate((b) => {
			const ref = document.createElement("button");
			ref.className = "small";
			ref.textContent = "Edit";
			ref.style.position = "fixed";
			document.body.append(ref);
			const line = ref.getBoundingClientRect().height;
			ref.remove();
			return {
				line,
				back: b.getBoundingClientRect().height,
				scroll: document.documentElement.scrollWidth,
				width: innerWidth,
			};
		});
		assert.ok(
			m.back <= m.line + 0.5,
			`back button ${m.back}px tall, one line is ${m.line}px`,
		);
		assert.ok(m.scroll <= m.width, `scrolls sideways: ${m.scroll}`);
	});

	test("1400px, Repos detail: the back button shows, chevron-left only, and goes back to the repo list [FOX-273 AC3]", async () => {
		await start("repos", DESKTOP);
		await openRepo();
		await assertBack(repoCard());
	});
});
