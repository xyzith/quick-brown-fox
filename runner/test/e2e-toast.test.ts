/**
 * FOX-86 end to end: one shared toast (<fox-toast>, a generic shadow
 * element) in each tab (對話, 工單, Runner, 每日測試) shows that tab's
 * errors and form problems, with one priority (newest action error > open
 * form problems > the chat list's load failure) and one look, floating at
 * the bottom centre; its × hides the shown message. One hub with the
 * ticket store and web build, a NOVA runner with the fake claude
 * (auto-start off), one page paired with it (fixtures/browser.ts) and
 * reloaded before each test. Refusals are made up with page.route (409) or
 * come from the runner (a base branch that does not exist).
 */

import assert from "node:assert/strict";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
	type SigningKey,
	signAuthorization,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import { loadConfig } from "../../hub/src/config.ts";
import type { Relay } from "../../hub/src/relay.ts";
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
	runnerDetails,
	webDirs,
} from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import { button, ticketsTab } from "./fixtures/tickets-ui.ts";
import { gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "fox.access" },
		"aud-runner",
	),
});

let tmp: string;
let repo: string;
let http: string;
let base: string;
let tickets: TicketStore;
let runnerStore: RunnerStore;
let relay: Relay;
let server: TestHub["server"] | undefined;
let made: TestHub["made"] | undefined;
let runner: Runner | undefined;
let admin: (AdminPage & { refreshHeaders(): Promise<void> }) | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let paths: RunnerPaths;

/** The NOVA runner on `paths` (a new one after a stop: same key, same pairing). */
async function startRunner() {
	runner = new Runner({
		paths,
		hubUrl: `${base}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		selfCheckIntervalMs: 60_000,
	});
	await runner.start();
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-toast-"));
	repo = await gitRepo(join(tmp, "repo"));
	const repos: Repo[] = [{ name: repo, path: repo }];
	const config = loadConfig({
		OWNER_EMAILS: OWNER,
		ACCESS_TEAM_DOMAIN: TEAM,
		ACCESS_AUD_HUB: "aud-hub",
		ACCESS_AUD_ADMIN: "aud-admin",
		ACCESS_AUD_RUNNER: "aud-runner",
	});
	runnerStore = new RunnerStore(join(tmp, "hub.db"));
	tickets = new TicketStore(join(tmp, "tickets.db"), undefined, repos);
	web = await webDirs();
	const built = buildWeb(web);
	const hub = await startHub({
		config,
		web,
		runners: runnerStore,
		tickets,
		repos,
		log: () => {},
	});
	server = hub.server;
	made = hub.made;
	relay = hub.relay;
	({ http, base } = hub);

	paths = { configDir: join(tmp, "config"), stateDir: join(tmp, "state") };
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	const deviceKey: SigningKey = await generateSigningKey();
	await writeFile(
		join(paths.configDir, "devices.json"),
		JSON.stringify([
			{ kid: deviceKey.kid, pub: deviceKey.pub, name: "cli", pairedAt: "x" },
		]),
		{ mode: 0o600 },
	);
	const runnerKey = await loadOrCreateRunnerKey(paths.configDir);
	runnerStore.add(runnerKey.pub, "NOVA", "nova");
	await startRunner();
	await built;
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(http, ownerHeaders);
		admin.page.setDefaultTimeout(10_000);
		await pairInPage(admin.page, controlSocket(paths), "Playwright FOX-86");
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

/** A browser test on a freshly loaded page: without Chromium it fails with the install command. */
const btest = (name: string, fn: (page: Page) => Promise<void>) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin, "the page paired in before()");
		await admin.refreshHeaders();
		await admin.page.unrouteAll({ behavior: "ignoreErrors" });
		// A fresh load (a goto that only changes the hash would not reload).
		await admin.page.goto("about:blank");
		await admin.page.goto("/admin#/chat");
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
		admin.errors.length = 0;
		await fn(admin.page);
		await sleep(100);
		// A refusal the test made up shows as a failed load; nothing else may.
		assert.deepEqual(
			admin.errors.filter((e) => !/status of 409/.test(e)),
			[],
		);
	});

// ---- the page ----

const tab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true });
const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const runnersTab = (page: Page) => page.locator("fox-app main > fox-runners");
const daily = (page: Page) => page.locator("fox-app main > fox-daily");
/** Its own settings form; the Weekly check section has another (FOX-261). */
const dailyForm = (page: Page) => daily(page).locator(":scope > fox-form");

type TabName = "fox-chat" | "fox-tickets" | "fox-runners" | "fox-daily";
/** The tab's own <fox-toast>. */
const toastOf = (page: Page, t: TabName) =>
	page.locator(`fox-app main > ${t} fox-toast`);
const dismiss = (toast: Locator) =>
	toast.getByRole("button", { name: "Dismiss" });

/** `toast` shows `text` (visible, an error). */
async function shows(toast: Locator, text: string | RegExp) {
	await toast.locator(".text").filter({ hasText: text }).waitFor();
	assert.equal(await toast.count(), 1, "one toast in the tab");
	assert.equal(await toast.isVisible(), true, "the toast is visible");
	assert.equal(await toast.getAttribute("hidden"), null);
	assert.equal(await toast.getAttribute("tone"), "bad");
}
/** `toast` is in the page but shows nothing (its host is hidden). */
async function empty(toast: Locator) {
	await toast.waitFor({ state: "attached" });
	await waitFor(
		() => toast.evaluate((e) => e.hasAttribute("hidden")),
		"the toast hidden",
		10_000,
	);
	assert.equal(await toast.isVisible(), false);
}
const textOf = async (toast: Locator) =>
	((await toast.locator(".text").textContent()) ?? "").trim();

/** Where and how a shown toast is drawn. */
const look = (toast: Locator) =>
	toast.evaluate((e) => {
		const s = getComputedStyle(e);
		const r = e.getBoundingClientRect();
		const text = e.shadowRoot?.querySelector(".text");
		const ts = text ? getComputedStyle(text) : undefined;
		return {
			position: s.position,
			bottom: s.bottom,
			zIndex: s.zIndex,
			offCentre: Math.round(r.left + r.width / 2 - innerWidth / 2),
			gapBelow: Math.round(innerHeight - r.bottom),
			textColor: ts?.color,
			fontSize: ts?.fontSize,
		};
	});

async function toTickets(page: Page, id?: number) {
	await page.evaluate(
		(h) => {
			location.hash = h;
		},
		id === undefined ? "#/tickets" : `#/tickets/FOX-${id}`,
	);
	await tab(page, "Tickets").click();
	await ticketsTab(page).locator("fox-ticket-list").waitFor();
}

// ---- tickets ----

const draft = (title: string) =>
	tickets.create(
		{
			title,
			repo,
			story: `身為擁有者，我想要${title}。`,
			acceptance: [`Given ${title}, When 看, Then 有`],
		},
		"user",
	).id;

/** A ticket running in a made-up session, with one pending decision D1. */
async function withDecision(title: string) {
	const id = draft(title);
	const t = tickets.get(id);
	assert.ok(t);
	tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await signAuthorization(await generateSigningKey(), t),
	);
	tickets.sessionOp(id, `s-${id}`, "status", { status: "running" });
	tickets.sessionOp(id, `s-${id}`, "decision", {
		what: "改用 A",
		why: "規格沒說",
	});
	relay.ticketChanged(id);
	return id;
}

const editor = (page: Page) => ticketsTab(page).locator("fox-ticket-form");
const detail = (page: Page) => ticketsTab(page).locator("fox-ticket-detail");

/** A draft's editor with its title emptied and 儲存 pressed: 標題必填. */
async function titleProblem(page: Page, title: string) {
	const id = draft(title);
	await toTickets(page, id);
	await button(detail(page), "Edit").click();
	const box = editor(page).getByLabel("Title");
	await box.fill("");
	await button(editor(page), "Save").click();
	return { id, box };
}

// ---- chat ----

/** 新對話 with a base branch the runner does not have: refused by the runner. */
async function refusedStart(page: Page) {
	await tab(page, "Chat").click();
	await button(chat(page), "+ New chat").click();
	const form = chat(page).locator("section.pane.new");
	await form.getByLabel("Mode").selectOption("worktree");
	await form
		.getByPlaceholder("Base branch (empty = current branch)")
		.fill("no-such-x");
	await form.getByLabel("Prompt").fill("FOX-86 起點");
	await button(form, "Start").click();
	return form;
}

// ---- runners and daily ----

const novaCard = (page: Page) =>
	runnersTab(page).locator("article.runner-card[data-runner='nova']");
const limitsBox = (page: Page) => novaCard(page).locator("input[name=limit]");

/** The Runner tab with NOVA's Details dialog open (its limit box, FOX-165). */
async function toRunners(page: Page) {
	await tab(page, "Runners").click();
	await runnerDetails(novaCard(page));
}
async function toDaily(page: Page) {
	await tab(page, "Daily tests").click();
	await dailyForm(page).getByLabel("Time").waitFor();
}

/** Only PUTs to `url` are refused (409 with `error`); the rest go through. */
const refusePut = (page: Page, url: string, error: string) =>
	page.route(url, (r) =>
		r.request().method() === "PUT"
			? r.fulfill({ status: 409, json: { error } })
			: r.fallback(),
	);

describe("the shared toast in the 對話 tab (FOX-86)", () => {
	btest(
		"a refused 新對話 shows in the chat's <fox-toast>, looking and placed like the toast of 工單, Runner and 每日測試 [FOX-86 AC1]",
		async (page) => {
			await refusedStart(page);
			const c = toastOf(page, "fox-chat");
			await shows(c, /\S/);
			assert.equal(
				await chat(page).locator("p.toast").count(),
				0,
				"no old p.toast in fox-chat",
			);
			const looks = { "fox-chat": await look(c) };
			assert.ok(
				["fixed", "absolute"].includes(looks["fox-chat"].position),
				`floats: ${looks["fox-chat"].position}`,
			);
			assert.ok(
				Math.abs(looks["fox-chat"].offCentre) <= 2,
				`centred: ${looks["fox-chat"].offCentre}px off`,
			);
			assert.ok(
				looks["fox-chat"].gapBelow >= 0 && looks["fox-chat"].gapBelow < 120,
				`at the bottom: ${looks["fox-chat"].gapBelow}px above it`,
			);

			await titleProblem(page, "AC1 工單");
			const t = toastOf(page, "fox-tickets");
			await shows(t, "Title is required");
			const ticketsLook = await look(t);
			await toRunners(page);
			await limitsBox(page).fill("9");
			await button(novaCard(page), "Save").click();
			const r = toastOf(page, "fox-runners");
			await shows(r, "from 1 to 5");
			const runnersLook = await look(r);
			// The modal dialog makes the tab bar inert: close it first.
			await page.keyboard.press("Escape");
			await toDaily(page);
			await dailyForm(page).getByLabel("Time").fill("");
			await button(dailyForm(page), "Save").click();
			const d = toastOf(page, "fox-daily");
			await shows(d, "Time is required");
			const dailyLook = await look(d);
			for (const [name, l] of [
				["fox-tickets", ticketsLook],
				["fox-runners", runnersLook],
				["fox-daily", dailyLook],
			] as const)
				assert.deepEqual(l, looks["fox-chat"], `${name} looks like fox-chat`);
		},
	);

	btest(
		"the list fails to load (NOVA down): the toast says so; 新對話 sent empty shows its problem instead; fixed, the list failure is back [FOX-86 AC3]",
		async (page) => {
			const c = toastOf(page, "fox-chat");
			await runner?.stop();
			try {
				await page.locator("header").getByText("NOVA offline").waitFor();
				await tab(page, "Chat").click();
				await shows(c, "No runner available");
				const listFailure = await textOf(c);
				await button(chat(page), "+ New chat").click();
				const form = chat(page).locator("section.pane.new");
				const prompt = form.getByLabel("Prompt");
				await prompt.fill("");
				await button(form, "Start").click();
				await shows(c, "Prompt is required");
				assert.doesNotMatch(await textOf(c), /No runner available/);
				await prompt.fill("AC3 改好了");
				await shows(c, "No runner available");
				assert.equal(await textOf(c), listFailure);
			} finally {
				await startRunner();
				await page.locator("header").getByText("NOVA offline").waitFor({
					state: "detached",
					timeout: 20_000,
				});
			}
		},
	);
});

describe("the shared toast in the 工單 tab (FOX-86)", () => {
	btest(
		"a 推翻 problem shows; a refused 取消工單 takes its place; once a reload clears that error the problem shows again [FOX-86 AC2]",
		async (page) => {
			const id = await withDecision("AC2 推翻");
			await toTickets(page, id);
			await detail(page)
				.getByPlaceholder("What instead (needed to override)")
				.waitFor();
			await button(detail(page), "Override").click();
			const t = toastOf(page, "fox-tickets");
			await shows(t, "to override");
			await page.route("**/admin/api/tickets/*/status", (r) =>
				r.fulfill({ status: 409, json: { error: "AC2 取消被拒" } }),
			);
			await button(detail(page), "Cancel ticket").click();
			// Asks first since FOX-91.
			await button(detail(page), "Confirm cancel").click();
			await shows(t, "AC2 取消被拒");
			assert.doesNotMatch(await textOf(t), /to override/);
			assert.equal(await ticketsTab(page).locator("p.toast").count(), 0);
			await page.unroute("**/admin/api/tickets/*/status");
			// A hint reloads the tab; the reload succeeds and clears the error.
			relay.ticketChanged(id);
			await shows(t, "to override");
			assert.doesNotMatch(await textOf(t), /AC2 取消被拒/);
			assert.equal(tickets.get(id)?.status, "running");
		},
	);

	btest(
		"a shown form problem goes when the form is fixed, and when the form leaves the page [FOX-86 AC5]",
		async (page) => {
			const t = toastOf(page, "fox-tickets");
			const { id, box } = await titleProblem(page, "AC5 草稿");
			await shows(t, "Title is required");
			await box.pressSequentially("AC5 改好");
			await empty(t);
			// Again, then away from the editor (to the list).
			await box.fill("");
			await button(editor(page), "Save").click();
			await shows(t, "Title is required");
			await toTickets(page);
			await empty(t);
			assert.equal(tickets.get(id)?.title, "AC5 草稿");
			// The Runner tab's 上限 form: fixed, its problem goes too.
			await toRunners(page);
			await limitsBox(page).fill("9");
			await button(novaCard(page), "Save").click();
			const r = toastOf(page, "fox-runners");
			await shows(r, "from 1 to 5");
			await limitsBox(page).fill("3");
			await empty(r);
		},
	);

	btest(
		"× hides the shown problem (click, Enter, Space); the same form sent again still invalid shows it again [FOX-86 AC6]",
		async (page) => {
			const t = toastOf(page, "fox-tickets");
			await titleProblem(page, "AC6 草稿");
			await shows(t, "Title is required");
			await dismiss(t).click();
			await empty(t);
			for (const key of ["Enter", "Space"]) {
				await button(editor(page), "Save").click();
				await shows(t, "Title is required");
				await dismiss(t).focus();
				await page.keyboard.press(key);
				await empty(t);
			}
			await button(editor(page), "Save").click();
			await shows(t, "Title is required");
		},
	);

	btest(
		"× on an action error (Enter on the focused button) hides it [FOX-86 AC6]",
		async (page) => {
			await refusedStart(page);
			const c = toastOf(page, "fox-chat");
			await shows(c, /\S/);
			const x = dismiss(c);
			assert.equal(await x.getAttribute("aria-label"), "Dismiss");
			await x.focus();
			assert.equal(
				await x.evaluate(
					(b) => (b.getRootNode() as ShadowRoot).activeElement === b,
				),
				true,
				"the × takes the focus",
			);
			await page.keyboard.press("Enter");
			await empty(c);
		},
	);
});

describe("the shared toast in the Runner and 每日測試 tabs (FOX-86)", () => {
	btest(
		"Runner: a refused 上限 save and a 上限 out of range show in its <fox-toast>; no error line in the tab [FOX-86 AC4]",
		async (page) => {
			await toRunners(page);
			await refusePut(
				page,
				"**/admin/api/runners/nova/settings",
				"AC4 上限被拒",
			);
			await limitsBox(page).fill("2");
			const limits = novaCard(page);
			await button(limits, "Save").click();
			const r = toastOf(page, "fox-runners");
			await shows(r, "AC4 上限被拒");
			assert.equal(
				await runnersTab(page).locator(":scope > p.bad").count(),
				0,
				"no error line in fox-runners",
			);
			await limitsBox(page).fill("9");
			await button(limits, "Save").click();
			await shows(r, "from 1 to 5");
			assert.doesNotMatch(await textOf(r), /AC4 上限被拒/);
			assert.equal(await runnersTab(page).locator(":scope > p.bad").count(), 0);
		},
	);

	btest(
		"每日測試: a refused save and an empty time show in its <fox-toast>; no error line in the tab [FOX-86 AC4]",
		async (page) => {
			await toDaily(page);
			await refusePut(page, "**/admin/api/daily", "AC4 每日被拒");
			await dailyForm(page).getByLabel("Time").fill("03:30");
			await button(dailyForm(page), "Save").click();
			const d = toastOf(page, "fox-daily");
			await shows(d, "AC4 每日被拒");
			assert.equal(
				await daily(page).locator(":scope > p.bad").count(),
				0,
				"no error line in fox-daily",
			);
			await dailyForm(page).getByLabel("Time").fill("");
			await button(dailyForm(page), "Save").click();
			await shows(d, "Time is required");
			assert.equal(await daily(page).locator(":scope > p.bad").count(), 0);
		},
	);
});

describe("the tabs keep no toast code of their own (FOX-86)", () => {
	test("chat, tickets, runners and daily have no toast or error line code; web-components.md lists fox-toast [FOX-86 AC7]", async () => {
		const own =
			/p\.bad\.toast|el\(\s*["']p\.bad["']|#renderToast|#toastLine|#errorLine|#toast\b/;
		for (const f of ["chat", "tickets", "runners", "daily"]) {
			const src = await readFile(join(ROOT, `hub/web/src/${f}.ts`), "utf8");
			assert.ok(!own.test(src), `${f}.ts still has ${src.match(own)?.[0]}`);
		}
		const components = await readFile(
			join(ROOT, ".claude/refs/web-components.md"),
			"utf8",
		);
		assert.match(components, /^### `fox-toast`$/m);
		const srcDir = join(ROOT, "hub/web/src");
		const sources = await Promise.all(
			(await readdir(srcDir))
				.filter((f) => f.endsWith(".ts"))
				.map((f) => readFile(join(srcDir, f), "utf8")),
		);
		const defined = sources.some((s) =>
			/customElements\.define\(\s*["']fox-toast["']/.test(s),
		);
		assert.ok(defined, "fox-toast is defined in hub/web/src");
	});
});
