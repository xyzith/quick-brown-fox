/**
 * FOX-172, what the owner sees: the project's name on the page and in the
 * manifest, and ticket references, new and old, in headless Chromium. One
 * hub with a runner (fixtures/rename.ts, pageWorld) for the file; nothing
 * seeded holds the old name, so any hit is the app's own text.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Page } from "playwright";
import { controlSocket } from "../src/paths.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import { closeBrowser, openAdmin } from "./fixtures/browser.ts";
import {
	OLD_ANYWHERE,
	OLD_REF,
	type PageWorld,
	pageWorld,
} from "./fixtures/rename.ts";
import { pairedPage } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

const NAME = "Quick Brown Fox";
const TABS = [
	"chat",
	"tickets",
	"runners",
	"daily",
	"usage",
	"repos",
	"concepts",
];

let tmp: string;
let w: PageWorld;
/** Two drafts: `second` is what old links and Depends on name. */
let first: number;
let second: number;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "rename-ui-"));
	w = await pageWorld(tmp);
	const draft = (title: string) =>
		w.tickets.create(
			{ title, repo: "demo", story: "s", acceptance: ["works"] },
			"user",
		).id;
	first = draft("First ticket");
	second = draft("Second ticket");
	await w.startRunner();
});
after(async () => {
	await closeBrowser();
	await w?.close();
	await rm(tmp, { recursive: true, force: true });
});

const paired = pairedPage(
	() => w.hub.http,
	ownerHeaders,
	() => controlSocket(w.paths),
);

/** The page at `hash`, its ticket detail's title line showing `title` when given. */
async function goTo(page: Page, hash: string, title?: string) {
	await page.evaluate((h) => {
		location.hash = h;
	}, hash);
	if (title) await titleLine(page, title).waitFor({ timeout: 10_000 });
}
const titleLine = (page: Page, title: string) =>
	page.locator(".chat-head strong:visible").filter({ hasText: title });
const hashOf = (page: Page) => page.evaluate(() => location.hash);

/** What the page shows the owner: its text, tooltips, labels and placeholders. */
const shownText = (page: Page) =>
	page.evaluate(() => {
		// biome-ignore lint/performance/useDomNodeTextContent: only what is rendered, one line per block
		const said = [document.title, document.body.innerText];
		for (const e of document.querySelectorAll<HTMLElement>("body *"))
			if (e.checkVisibility())
				for (const a of ["title", "aria-label", "placeholder"])
					said.push(e.getAttribute(a) ?? "");
		return said.join("\n");
	});
const oldLines = (text: string) =>
	text.split("\n").filter((l) => OLD_ANYWHERE.test(l));

test("the title, the header, the web app manifest and the hub's front page say Quick Brown Fox [FOX-172 AC1]", async () => {
	const { page } = await paired();
	assert.match(await page.title(), new RegExp(`^(\\(\\d+\\) )?${NAME}$`));
	assert.equal(await page.locator("header h1").textContent(), NAME);
	const get = async (path: string) =>
		(
			await fetch(`${w.hub.http}${path}`, { headers: await ownerHeaders() })
		).text();
	const manifest = JSON.parse(await get("/admin/manifest.webmanifest"));
	assert.equal(manifest.name, NAME);
	const front = await get("/");
	assert.ok(front.includes(`<title>${NAME}</title>`), front);
	assert.doesNotMatch(front, OLD_ANYWHERE);
});

test("the unpaired page names the new runner command and never the old project name [FOX-172 AC1]", async () => {
	const { page, context } = await openAdmin(w.hub.http, ownerHeaders);
	try {
		await page.getByLabel("Device name").waitFor();
		const text = await shownText(page);
		assert.deepEqual(oldLines(text), []);
		assert.match(text, /fox-runner pair/);
	} finally {
		await context.close();
	}
});

test("no tab, form, ticket or repo page shows the old project name or an old ticket reference [FOX-172 AC1]", async () => {
	const { page } = await paired();
	const hits: string[] = [];
	const look = async (where: string) => {
		for (const l of oldLines(await shownText(page)))
			hits.push(`${where}: ${l}`);
	};
	for (const tab of TABS) {
		await goTo(page, `#/${tab}`);
		await page.locator("nav.tabs button.active").waitFor();
		await page.waitForLoadState("networkidle");
		if (tab === "runners")
			await page.getByRole("button", { name: "Add runner" }).click();
		await look(tab);
	}
	await goTo(page, "#/chat/new");
	await page.getByRole("heading", { name: "New chat" }).waitFor();
	await look("New chat");
	await goTo(page, "#/repos/demo");
	await page.getByRole("heading", { name: "demo" }).first().waitFor();
	await look("repo page");
	await goTo(page, `#/tickets/${first}`, "First ticket");
	await look("ticket");
	await page
		.getByRole("button", { name: "Edit", exact: true })
		.click({ timeout: 10_000 });
	await page.locator("input[name=depends]:visible").waitFor();
	await look("ticket form");
	assert.deepEqual(hits, []);
});

test("a new ticket is FOX-<id> in the list, in its detail and in its URL [FOX-172 AC2]", async () => {
	const { page } = await paired();
	await goTo(page, "#/tickets");
	await page.getByRole("button", { name: "Tickets", exact: true }).click();
	const row = page.locator(`button.session[data-ticket="${second}"]`);
	await row.click();
	await titleLine(page, "Second ticket").waitFor();
	assert.equal(await hashOf(page), `#/tickets/FOX-${second}`);
	assert.match(
		(await titleLine(page, "Second ticket").textContent()) ?? "",
		new RegExp(`^FOX-${second} `),
	);
	assert.match((await row.textContent()) ?? "", new RegExp(`FOX-${second}\\b`));
});

test("an old link opens the ticket and the address becomes FOX-<id>, on load and in an open page [FOX-172 AC3]", async () => {
	const { page } = await paired();
	const old = `#/tickets/${OLD_REF}${second}`;
	await goTo(page, "#/tickets");
	await goTo(page, old, "Second ticket");
	assert.equal(await hashOf(page), `#/tickets/FOX-${second}`);
	await page.goto("about:blank");
	await page.goto(`/admin${old}`);
	await titleLine(page, "Second ticket").waitFor();
	assert.equal(await hashOf(page), `#/tickets/FOX-${second}`);
});

test("an old reference typed in Depends on is that ticket, shown as FOX-<id>; the API takes both forms in its path [FOX-172 AC3]", async () => {
	const { page } = await paired();
	await goTo(page, `#/tickets/${first}`, "First ticket");
	const form = page.locator("div.depends");
	await form.locator("input[name=depends]").fill(`${OLD_REF}${second}`);
	await form.getByRole("button", { name: "Update" }).first().click();
	await waitFor(
		() => w.tickets.get(first)?.dependsOn?.length,
		"the prerequisite is saved",
	);
	assert.deepEqual(w.tickets.get(first)?.dependsOn, [second]);
	const link = page.locator(".depends a.link");
	await link.waitFor();
	assert.match(
		(await link.textContent()) ?? "",
		new RegExp(`^FOX-${second}\\b`),
	);
	assert.equal(await link.getAttribute("href"), `#/tickets/FOX-${second}`);
	for (const ref of [`FOX-${second}`, `${OLD_REF}${second}`]) {
		const res = await fetch(`${w.hub.http}/admin/api/tickets/${ref}`, {
			headers: await ownerHeaders(),
		});
		assert.equal(res.status, 200, ref);
		assert.equal((await res.json()).ticket.id, second, ref);
	}
});
