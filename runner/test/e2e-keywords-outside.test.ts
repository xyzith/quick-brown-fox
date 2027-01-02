import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import type { Locator } from "playwright";
import { controlSocket } from "../src/paths.ts";
import { agentPage } from "./fixtures/agents.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import { GALLERY_REPO, galleryWorld } from "./fixtures/repo-gallery.ts";
import {
	type RepoWorld,
	repoSetup,
	repoTeardown,
} from "./fixtures/repo-world.ts";
import {
	reportsBody,
	reportsFolder,
	reportsHubOption,
	reportsPut,
} from "./fixtures/reports.ts";
import { gotoTicket } from "./fixtures/ticket-loads.ts";
import { ticketDetail } from "./fixtures/tickets-ui.ts";
import { sleep } from "./fixtures/util.ts";

before(() => repoSetup("fox-e2e-keywords-outside-", { web: true }));
afterEach(repoTeardown);
after(closeBrowser);

const AWAY = "https://example.invalid";
const HTML = [
	`<img src="${AWAY}/raw.png" onerror="document.title='ran'">`,
	`<script src="${AWAY}/s.js"></script>`,
	`<iframe src="${AWAY}/frame"></iframe>`,
];
const HOSTILE = `- **燈塔**：Shines far. ![a chart](${AWAY}/chart.png) ${HTML.join(" ")}\n`;

async function watchedPage(w: RepoWorld) {
	const a = await agentPage(w.http, controlSocket(w.paths));
	const outside: string[] = [];
	a.context.on("request", (r) => {
		const u = new URL(r.url());
		const local = ["data:", "blob:", "about:"].includes(u.protocol);
		if (!local && u.origin !== w.http) outside.push(r.url());
	});
	a.errors.length = 0;
	return { a, outside };
}

async function opensHarmless(a: AdminPage, outside: string[], text: Locator) {
	await text
		.locator("fox-keyword")
		.filter({ hasText: "燈塔" })
		.hover({ timeout: 20_000 });
	const card = a.page
		.locator("fox-keyword-card")
		.filter({ visible: true, hasText: "Shines far." });
	await card.waitFor({ timeout: 5_000 });
	await sleep(500);
	assert.deepEqual(outside, [], "no request left the hub");
	assert.equal(
		await card.locator("img, script, iframe, object, embed").count(),
		0,
	);
	const link = card.locator(`a[href="${AWAY}/chart.png"]`);
	assert.match((await link.textContent({ timeout: 5_000 })) ?? "", /a chart/);
	for (const html of HTML)
		assert.equal(await card.filter({ hasText: html }).count(), 1, html);
	assert.notEqual(await a.page.title(), "ran");
	assert.deepEqual(a.errors, [], "nothing the CSP had to stop");
}

test("an outside picture in an explanation is only a link in the card, HTML is text, and nothing is asked of another site [FOX-429 AC9]", async () => {
	const w = await galleryWorld({ "lore/glossary.md": HOSTILE });
	const { id } = w.tickets.create(
		{
			title: "A lamp",
			repo: GALLERY_REPO.name,
			story: "去燈塔。",
			acceptance: ["ok"],
		},
		"user",
	);
	const { a, outside } = await watchedPage(w);
	await gotoTicket(a.page, id);
	await opensHarmless(
		a,
		outside,
		ticketDetail(a.page).locator(".card-story .md"),
	);
});

test("an outside picture and HTML in a report's own explanation ask nothing of another site when its card opens [FOX-429 AC9]", async () => {
	const dir = await reportsFolder();
	await reportsPut(
		dir,
		"Garden notes",
		"2026-05-01",
		`# Digest\n\n## 名詞\n\n${HOSTILE}\n## 今天\n\n今天去燈塔。\n`,
	);
	const w = await galleryWorld({}, {}, reportsHubOption(dir));
	const { a, outside } = await watchedPage(w);
	await a.page.goto("/admin#/reports/Garden%20notes/2026-05-01");
	await a.page.reload();
	await opensHarmless(
		a,
		outside,
		reportsBody(a.page).filter({ hasText: "今天去燈塔。" }),
	);
});
