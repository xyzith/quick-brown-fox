/**
 * FOX-128 in headless Chromium: the Repos tab (`#/repos`): the list, 「Add
 * repo」 (signed with the page's device key) and a repo's settings page
 * (`#/repos/<name>`: Git URL, read-only path, Deploy script, Save = sign
 * and store). A repo added there shows in the three repo selects at once,
 * and stays after a reload and a hub restart. Each test its own hub with
 * one runner the page is paired with (`fixtures/repo-world.ts`).
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page } from "playwright";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	markerLines,
	markerScript,
	repoAdded,
	repoDevice,
	repoHandIn,
	repoListed,
	repoPage,
	repoReady,
	repoReboot,
	repoRunner,
	repoSays,
	repoSessionHandIn,
	repoSetup,
	repoStatus,
	repoTeardown,
	repoTicket,
	repoWorld,
} from "./fixtures/repo-world.ts";
import {
	button,
	openTicket,
	reloadTickets,
	ticketDetail,
	ticketForm,
	ticketList,
	ticketNew,
} from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

const APP = { name: "demo-app", path: "work/demo-app" };

before(async () => {
	await repoSetup("fox-e2e-repos-ui-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

const main = (page: Page) => page.locator("fox-app main");
const repoRow = (page: Page, name: string) =>
	main(page).locator(`[data-repo="${name}"]`);
async function toRepos(page: Page) {
	await page
		.locator("nav.tabs")
		.getByRole("button", { name: "Repos", exact: true })
		.click();
}
const optionValues = (sel: ReturnType<Page["locator"]>) =>
	sel
		.locator("option")
		.evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));

describe("the Repos tab (FOX-128)", () => {
	test("Add repo (name, Git URL, empty path = work/<name>): without a reload the new ticket, draft edit and new chat selects offer it; it stays after a reload and a hub restart [FOX-128 AC1]", async () => {
		const w = await repoWorld({ clone: [APP.path] });
		await repoAdded(w, { ...APP, url: w.up });
		// A draft to edit later.
		const draft = w.tickets.create(
			{
				title: "草稿",
				repo: APP.name,
				story: "身為擁有者，我想要草稿。",
				acceptance: ["照做"],
			},
			"user",
		).id;
		await repoRunner(w);
		const page = await repoPage(w);
		await toRepos(page);
		await repoRow(page, APP.name).waitFor();
		await main(page).getByRole("button", { name: "Add repo" }).click();
		await main(page).getByLabel("Name", { exact: true }).fill("new-app");
		await main(page).getByLabel("Git URL", { exact: true }).fill(w.up);
		await main(page).getByRole("button", { name: "Add", exact: true }).click();
		const row = repoRow(page, "new-app");
		await row.waitFor();
		const text = (await row.textContent()) ?? "";
		assert.ok(text.includes("work/new-app"), "path defaults to work/<name>");
		assert.ok(text.includes(w.up), "URL shown");
		assert.doesNotMatch(text, /Unsigned/);
		const listed = await repoListed(w, "new-app");
		assert.equal(listed?.path, "work/new-app");
		assert.equal(listed?.url, w.up);
		assert.equal(listed?.signed, true, "signed by the page");

		// ＋ New ticket's Repo select.
		await reloadTickets(page);
		await button(ticketList(page), "+ New ticket").click();
		await waitFor(
			async () =>
				(await optionValues(ticketNew(page).getByLabel("Repo"))).includes(
					"new-app",
				),
			"new ticket form offers new-app",
		);
		// The draft editor's Repo select.
		await openTicket(page, draft);
		await ticketDetail(page).getByRole("button", { name: "Edit" }).click();
		await waitFor(
			async () =>
				(await optionValues(ticketForm(page).getByLabel("Repo"))).includes(
					"new-app",
				),
			"draft editor offers new-app",
		);
		// New chat's working directory select.
		await page
			.locator("nav.tabs")
			.getByRole("button", { name: "Chat", exact: true })
			.click();
		const chat = main(page).locator("fox-chat");
		await chat.getByRole("button", { name: "+ New chat" }).click();
		const form = chat.locator("section.pane.new");
		assert.ok(
			(await optionValues(form.getByLabel("Directory"))).includes("new-app"),
			"new chat offers new-app",
		);

		// After a reload.
		await page.reload();
		await toRepos(page);
		await repoRow(page, "new-app").waitFor();
		// After a hub restart on the same hub.db.
		await repoReboot(w);
		await page.reload();
		await toRepos(page);
		await repoRow(page, "new-app").waitFor();
		assert.equal((await repoListed(w, "new-app"))?.signed, true);
	});

	test("a repo's settings page: Git URL editable, path read-only, Deploy script; Save signs it and the next 驗收 runs the new script [FOX-128 AC9]", async () => {
		const w = await repoWorld({ clone: [APP.path] });
		const marker = join(w.dir, "marker");
		await repoAdded(w, {
			...APP,
			url: w.up,
			deploy: markerScript(marker, "v1"),
		});
		await repoRunner(w);
		const d = await repoDevice(w);
		const page = await repoPage(w);
		await page.goto(`/admin#/repos/${APP.name}`);
		const url = main(page).getByLabel("Git URL", { exact: true });
		await url.waitFor();
		assert.equal(await url.inputValue(), w.up);
		assert.ok(await url.isEditable());
		assert.ok(
			((await main(page).textContent()) ?? "").includes(APP.path),
			"path shown",
		);
		const pathInputs = main(page).locator(
			"input:not([readonly]):not([disabled])",
		);
		for (const v of await pathInputs.evaluateAll((is) =>
			is.map((i) => (i as HTMLInputElement).value),
		))
			assert.notEqual(v, APP.path, "the path is not editable");
		const script = main(page).getByLabel("Deploy script", { exact: true });
		assert.match(await script.inputValue(), /v1/);
		await script.fill(markerScript(marker, "v2"));
		await main(page).getByRole("button", { name: "Save", exact: true }).click();
		await waitFor(
			async () => /v2/.test((await repoListed(w, APP.name))?.deploy ?? ""),
			"saved",
		);
		assert.equal((await repoListed(w, APP.name))?.signed, true);

		const id = await repoHandIn(w, APP, "新 script", "new.txt");
		await d.accept(repoTicket(w, id));
		await repoStatus(w, id, "done");
		await repoSays(w, id, /deployed/);
		assert.deepEqual(
			(await markerLines(marker)).map((l) => l.split(" ")[1]),
			["v2"],
		);
	});

	test("an imported repo's row says Unsigned; the owner opens it, fills the URL and a script and saves: no longer Unsigned, and the next 驗收 deploys [FOX-128 AC10]", async () => {
		const w = await repoWorld({ importJson: [APP] });
		// No clone on the hub's side, so no URL yet (D3).
		await repoRunner(w);
		const d = await repoDevice(w);
		const page = await repoPage(w);
		await toRepos(page);
		const row = repoRow(page, APP.name);
		await row.waitFor();
		assert.match((await row.textContent()) ?? "", /Unsigned/);
		await row.click();
		const url = main(page).getByLabel("Git URL", { exact: true });
		await url.waitFor();
		assert.equal(await url.inputValue(), "");
		await url.fill(w.up);
		const marker = join(w.dir, "marker");
		await main(page)
			.getByLabel("Deploy script", { exact: true })
			.fill(markerScript(marker, "after-sign"));
		await main(page).getByRole("button", { name: "Save", exact: true }).click();
		await waitFor(
			async () => (await repoListed(w, APP.name))?.signed === true,
			"signed",
		);
		// The open tab's button reloads in place: List goes back to the list.
		await main(page).getByRole("button", { name: "List", exact: true }).click();
		await waitFor(
			async () => !/Unsigned/.test((await row.textContent()) ?? ""),
			"the row no longer says Unsigned",
		);

		// The runner has no clone: the ticket's start clones it (signed now).
		const id = await repoReady(w, "簽名後第一張", APP.name);
		await repoSessionHandIn(w, id, "first.txt");
		await d.accept(repoTicket(w, id));
		await repoStatus(w, id, "done");
		await repoSays(w, id, /deployed/);
		assert.deepEqual(
			(await markerLines(marker)).map((l) => l.split(" ")[1]),
			["after-sign"],
		);
	});
});
