/**
 * FOX-26 end to end: the 工單 tab keeps a draft being edited while the hub
 * pushes changes, and Approve in the detail signs, in headless Chromium
 * (fixtures/browser.ts). One hub with the ticket store and web
 * build, a NOVA runner with the fake claude (auto-start off, so nothing
 * approved here runs), and the page paired with it the way the owner does.
 * Tickets live in a temp repo on the hub's repo list.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Repo } from "@fox/shared";
import type { Locator, Page } from "playwright";
import { loadConfig } from "../../hub/src/config.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, OWNER, ownerHeaders, TEAM } from "./fixtures/access.ts";
import {
	type AdminPage,
	buildWeb,
	closeBrowser,
	launchBrowser,
	openAdmin,
	pairInPage,
	webDirs,
} from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import { prioIcon } from "./fixtures/tickets-ui.ts";
import { gitRepo, homeIn, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

let tmp: string;
let repo: string;
let http: string;
let tickets: TicketStore;
let server: TestHub["server"] | undefined;
let made: TestHub["made"] | undefined;
let runner: Runner | undefined;
let admin: AdminPage | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let paths: RunnerPaths;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-tickets-"));
	repo = await gitRepo(join(tmp, "repo"));
	const repos: Repo[] = [{ name: repo, path: repo }];
	const config = loadConfig({
		OWNER_EMAILS: OWNER,
		ACCESS_TEAM_DOMAIN: TEAM,
		ACCESS_AUD_HUB: "aud-hub",
		ACCESS_AUD_ADMIN: "aud-admin",
		ACCESS_AUD_RUNNER: "aud-runner",
	});
	const store = new RunnerStore(join(tmp, "hub.db"));
	tickets = new TicketStore(join(tmp, "tickets.db"), undefined, repos);
	web = await webDirs();
	const built = buildWeb(web);
	const hub = await startHub({
		config,
		web,
		runners: store,
		tickets,
		repos,
		log: () => {},
	});
	server = hub.server;
	made = hub.made;
	http = hub.http;

	paths = { configDir: join(tmp, "config"), stateDir: join(tmp, "state") };
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	// Auto-start off: a ticket approved here must not start a session.
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	const runnerKey = await loadOrCreateRunnerKey(paths.configDir);
	store.add(runnerKey.pub, "NOVA", "nova");
	runner = new Runner({
		home: homeIn(tmp),
		paths,
		hubUrl: `${hub.base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "fox.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		selfCheckIntervalMs: 60_000,
	});
	await runner.start();
	await built;
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(http, ownerHeaders);
		await pairInPage(admin.page, controlSocket(paths), "Playwright #26");
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
	} catch {
		// Each test fails on its own (launchBrowser says why).
	}
});

after(async () => {
	await admin?.context.close();
	await closeBrowser();
	await runner?.stop();
	made?.close();
	server?.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

/** A browser test: without Chromium it fails with the install command. */
const btest = (name: string, fn: (page: Page) => Promise<void>) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin, "the page paired in before()");
		await fn(admin.page);
		await sleep(100);
		assert.deepEqual(admin.errors, []);
	});

/** The owner's ticket API, as the page calls it (each call pushes {t:"tickets"}). */
async function api(method: string, path: string, body?: unknown) {
	const res = await fetch(`${http}/admin/api/tickets${path}`, {
		method,
		headers: {
			...(await ownerHeaders()),
			"X-Fox": "1",
			...(body !== undefined && { "Content-Type": "application/json" }),
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	assert.ok(res.ok, `${method} ${path}: ${await res.clone().text()}`);
	return res.json();
}

const tab = (page: Page) => page.locator("fox-app main > fox-tickets");
const list = (page: Page) => tab(page).locator("fox-ticket-list");
const row = (page: Page, id: number) =>
	list(page).locator(`button.session[data-ticket="${id}"]`);
const form = (page: Page) => tab(page).locator("fox-ticket-form");
const detail = (page: Page) => tab(page).locator("fox-ticket-detail");
/** The 工單 tab, freshly loaded (the tab button reloads the list). */
async function toTicketsTab(page: Page) {
	await page
		.locator("nav.tabs")
		.getByRole("link", { name: "Tickets", exact: true })
		.click();
	await list(page).waitFor();
}
/** The element with the focus, inside `scope`, is `field`. */
const focused = (field: Locator) =>
	field.evaluate((e) => document.activeElement === e);

describe("the 工單 tab as custom elements (FOX-26)", () => {
	const spec = (title: string) => ({
		title,
		repo,
		story: `身為擁有者，我想要${title}。`,
		acceptance: [`Given ${title}, When 看, Then 有`],
	});
	let a: number;
	let b: number;
	before(() => {
		a = tickets.create(spec("第一張草稿"), "user").id;
		b = tickets.create(spec("第二張草稿"), "user").id;
	});

	/** 編輯 on draft `id`: the form, with the title typed and the story focused. */
	async function editAndType(page: Page, id: number) {
		await row(page, id).click();
		await detail(page).getByRole("button", { name: "Edit" }).click();
		await form(page)
			.getByRole("heading", { name: `Edit FOX-${id}` })
			.waitFor();
		await form(page).evaluate((e) => {
			(e as HTMLElement).dataset.mark = "same";
		});
		await form(page).getByLabel("Title").fill("打到一半的標題");
		const story = form(page).getByLabel("Story");
		await story.click();
		await story.press("End");
		await story.pressSequentially("還在打");
		return story;
	}
	/** The form still holds what was typed, with the focus, in the same element. */
	async function formKept(page: Page, id: number, story: Locator) {
		assert.equal(
			await form(page).getAttribute("data-mark"),
			"same",
			"the same fox-ticket-form",
		);
		await form(page)
			.getByRole("heading", { name: `Edit FOX-${id}` })
			.waitFor();
		assert.equal(
			await form(page).getByLabel("Title").inputValue(),
			"打到一半的標題",
		);
		assert.match(await story.inputValue(), /還在打$/);
		assert.equal(await focused(story), true, "the story box has the focus");
	}

	btest(
		"editing draft #N with text typed: the hub pushes #N changed; the form keeps its text and focus [FOX-26 AC2]",
		async (page) => {
			await toTicketsTab(page);
			const story = await editAndType(page, a);
			// A change to #N itself (priority is not spec: allowed while editing).
			await api("POST", `/${a}/priority`, { priority: "high" });
			await prioIcon(row(page, a), "High").waitFor();
			await formKept(page, a, story);
			assert.equal(tickets.get(a)?.title, "第一張草稿", "nothing saved");
			// The list is still the list, and 儲存 sends what was typed.
			await form(page).getByRole("button", { name: "Save" }).click();
			await waitFor(
				() => tickets.get(a)?.title === "打到一半的標題",
				"saved what was typed",
			);
			assert.match(tickets.get(a)?.story ?? "", /還在打$/);
			await detail(page)
				.locator(".chat-head strong")
				.filter({ hasText: `FOX-${a} 打到一半的標題` })
				.waitFor();
		},
	);

	btest(
		"editing draft #N: the hub pushes another ticket #M changed; the list shows #M's new text and the form is untouched [FOX-26 AC3]",
		async (page) => {
			await toTicketsTab(page);
			const story = await editAndType(page, a);
			await api("PUT", `/${b}`, { ...spec("第二張改過了"), weight: "heavy" });
			await row(page, b)
				.filter({ hasText: `FOX-${b} 第二張改過了` })
				.waitFor();
			await row(page, b).filter({ hasText: "Heavy" }).waitFor();
			await formKept(page, a, story);
			// Leaving the form is the owner's move: another ticket in the list.
			await row(page, b).click();
			await form(page).waitFor({ state: "detached" });
		},
	);

	btest(
		"a draft: 核准 in fox-ticket-detail makes it ready (signed), and the list row says 已核准 [FOX-26 AC4]",
		async (page) => {
			await toTicketsTab(page);
			await row(page, b).click();
			const go = detail(page).getByRole("button", { name: "Approve" });
			await go.click();
			const now = await waitFor(() => {
				const t = tickets.get(b);
				return t?.status === "ready" && t;
			}, "ready in the hub");
			assert.equal(now.authorization?.body.ticket, b, "a signed grant");
			await row(page, b).filter({ hasText: "Approved" }).waitFor();
			await detail(page)
				.locator(".chat-head .sub")
				.filter({ hasText: /^\S+ Approved Heavy/ })
				.waitFor();
			await detail(page).getByRole("button", { name: "Start" }).waitFor();
			assert.equal(
				await row(page, b).getAttribute("class"),
				"session row active",
			);
			tickets.setStatusByUser(b, "cancelled");
		},
	);
});
