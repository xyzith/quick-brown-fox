/**
 * FOX-139 end to end: the icon-only tab bar, the phone's one-line header with
 * its runner status toggle, and the phone's Chat and Tickets lists filling
 * the screen, in headless Chromium. One hub with two runners, NOVA and Lab
 * (auto-start off; their quota windows are seeded in quota.json), more
 * tickets and ended sessions than fit a screen, and one page paired with
 * NOVA. Each test reloads the page; the one that changes Lab's key is last.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Repo } from "@fox/shared";
import type { Locator, Page } from "playwright";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import {
	buildWeb,
	closeBrowser,
	launchBrowser,
	openAdmin,
	pairInPage,
	webDirs,
} from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import { button, ticketList, ticketsTab } from "./fixtures/tickets-ui.ts";
import { gitRepo, sleep, waitFor, withSync } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const PHONE = { width: 390, height: 800 };
const DESKTOP = { width: 1400, height: 900 };
/** Tickets and sessions in the lists: more than either screen holds. */
const MANY = 40;
/** The tabs by name, with the hash each one opens. */
const TABS = {
	Chat: "#/chat",
	Tickets: "#/tickets",
	Runners: "#/runners",
	"Daily tests": "#/daily",
	Usage: "#/usage",
	Repos: "#/repos",
	Concepts: "#/concepts",
} as const;
type TabName = keyof typeof TABS;
const TAB_NAMES = Object.keys(TABS) as TabName[];

const RUNNERS = {
	nova: { name: "NOVA", five: 0.66, seven: 0.33 },
	lab: { name: "Lab", five: 0.41, seven: 0.12 },
} as const;
type Id = keyof typeof RUNNERS;

let tmp: string;
let repos: Repo[];
let store: RunnerStore;
let hub: TestHub | undefined;
let admin: Awaited<ReturnType<typeof openAdmin>> | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
const live: Partial<Record<Id, Runner>> = {};

const pathsOf = (id: Id): RunnerPaths => ({
	configDir: join(tmp, `${id}-config`),
	stateDir: join(tmp, id),
});

const claudeDir = (id: Id) => join(tmp, `${id}-claude`);

/** Runner `id`'s dirs: auto-start off, logged in to its own account, its quota windows reported a moment ago. */
async function prepare(id: Id) {
	const { configDir, stateDir } = pathsOf(id);
	await mkdir(configDir, { recursive: true, mode: 0o700 });
	await mkdir(stateDir, { recursive: true, mode: 0o700 });
	const now = Date.now();
	const { five, seven } = RUNNERS[id];
	const json = (file: string, v: unknown) =>
		writeFile(join(stateDir, file), JSON.stringify(v), { mode: 0o600 });
	await json("settings.json", { autoStart: false });
	// A Claude account of its own: runners on one account share their quota.
	await mkdir(claudeDir(id), { recursive: true, mode: 0o700 });
	await writeFile(
		join(claudeDir(id), ".credentials.json"),
		JSON.stringify({
			claudeAiOauth: {
				accessToken: "x",
				refreshToken: "x",
				expiresAt: now + 24 * 3_600_000,
				accountUuid: `account-${id}`,
			},
		}),
		{ mode: 0o600 },
	);
	// Resets in 2h40m and 3d12h: 2h…m and 3d…h for as long as this file runs.
	await json("quota.json", {
		windows: {
			five_hour: {
				status: "allowed",
				utilization: five,
				resetsAt: now + 160 * 60_000,
			},
			seven_day: {
				status: "allowed",
				utilization: seven,
				resetsAt: now + 84 * 3_600_000,
			},
		},
		resumes: [],
		observedAt: now,
	});
}

/** An ended session on NOVA's disk, as one that ran before. */
async function endedSession(n: number) {
	const id = randomUUID();
	const dir = join(pathsOf("nova").stateDir, "sessions", id);
	await mkdir(dir, { recursive: true });
	const at = new Date(Date.now() - (n + 1) * 60_000);
	await writeFile(
		join(dir, "meta.json"),
		JSON.stringify({
			id,
			cwd: repos[0].path,
			createdAt: at.toISOString(),
			title: `Old session ${n}`,
		}),
	);
	const out = join(dir, "out.jsonl");
	await writeFile(out, `${JSON.stringify({ type: "result", result: "x" })}\n`);
	await utimes(out, at, at);
}

const theHub = () => hub as TestHub;
const isOnline = (id: Id) => theHub().relay.runnerState(id).online;

async function bring(id: Id) {
	const runner = new Runner({
		paths: pathsOf(id),
		home: join(tmp, `${id}-home`),
		claudeConfigDir: claudeDir(id),
		hubUrl: `${theHub().base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "runner.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		selfCheckIntervalMs: 60_000,
		quotaProbeIdleMs: 3_600_000,
	});
	live[id] = runner;
	await runner.start();
	await waitFor(() => isOnline(id), `${id} online`);
}
async function takeOff(id: Id) {
	await live[id]?.stop();
	delete live[id];
	await waitFor(() => !isOnline(id), `${id} offline`);
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-mobile-"));
	repos = [{ name: "fox", path: withSync(gitRepo(join(tmp, "repo"))) }];
	store = new RunnerStore(join(tmp, "hub.db"));
	const tickets = new TicketStore(join(tmp, "hub.db"), undefined, repos);
	for (let n = 1; n <= MANY; n++)
		tickets.create(
			{
				title: `Ticket number ${n}`,
				repo: "fox",
				story: "As the owner I want it so that it is there.",
				acceptance: ["Given it, When I look, Then it is there"],
			},
			"user",
		);
	for (const id of ["nova", "lab"] as const) {
		await prepare(id);
		const { pub } = await loadOrCreateRunnerKey(pathsOf(id).configDir);
		store.add(pub, RUNNERS[id].name, id);
	}
	for (let n = 0; n < MANY; n++) await endedSession(n);
	web = await webDirs();
	const built = buildWeb(web);
	hub = await startHub({ web, runners: store, tickets, repos, log: () => {} });
	await bring("nova");
	await bring("lab");
	await Promise.all([built, launchBrowser().catch(() => {})]);
	try {
		admin = await openAdmin(hub.http, ownerHeaders);
		await pairInPage(
			admin.page,
			controlSocket(pathsOf("nova")),
			"Playwright",
			"nova",
		);
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
	} catch {
		// Each test fails on its own (launchBrowser says why).
	}
});

after(async () => {
	await admin?.context.close();
	await closeBrowser();
	for (const r of Object.values(live)) await r.stop();
	hub?.made.close();
	hub?.server.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

/** A browser test at a viewport size, on the freshly loaded Runners tab. */
const btest = (
	name: string,
	size: { width: number; height: number },
	fn: (page: Page) => Promise<void>,
) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin, "the page paired in before()");
		const { page, errors } = admin;
		await admin.refreshHeaders();
		await page.setViewportSize(size);
		await page.evaluate((h) => {
			location.hash = h;
		}, TABS.Runners);
		await page.reload();
		await page.locator("nav.tabs").waitFor({ state: "visible" });
		await page
			.locator("fox-runner-status")
			.filter({ hasText: /66%/ })
			.waitFor({ state: "attached" });
		// One page for the file: each test reports only its own errors.
		errors.length = 0;
		await fn(page);
		await sleep(100);
		assert.deepEqual(errors, []);
	});

// ---- page helpers ----

const header = (page: Page) => page.locator("header");
const tabButton = (page: Page, name: TabName) =>
	button(page.locator("nav.tabs"), name);
async function toTab(page: Page, name: TabName) {
	await tabButton(page, name).click();
	await page.waitForURL((u) => u.hash === TABS[name]);
}

const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const chatList = (page: Page) => chat(page).locator(".sessions");
const newChat = (page: Page) => button(chat(page), "+ New chat");
/** The section with the visible heading `name` (New chat's form, Tickets' intro). */
const sectionOf = (tab: Locator, page: Page, name: string) =>
	tab
		.locator("section")
		.filter({ has: page.getByRole("heading", { name, exact: true }) });
const chatForm = (page: Page) => sectionOf(chat(page), page, "New chat");
const ticketsIntro = (page: Page) =>
	sectionOf(ticketsTab(page), page, "Tickets");

/** What the owner can read in `l`, spaces collapsed (hidden parts are not in it). */
const shown = async (l: Locator) =>
	// biome-ignore lint/performance/useDomNodeTextContent: hidden text must not count
	(await l.innerText()).replace(/\s+/g, " ").trim();

async function boxOf(l: Locator, what: string) {
	const b = await l.boundingBox();
	assert.ok(b, `${what} is on the page`);
	return {
		left: b.x,
		right: b.x + b.width,
		top: b.y,
		bottom: b.y + b.height,
		height: b.height,
	};
}
const near = (a: number, b: number, what: string) =>
	assert.ok(Math.abs(a - b) <= 1, `${what}: ${a} vs ${b}`);

/** `l` lies inside the screen. */
async function onScreen(page: Page, l: Locator, what: string) {
	const b = await boxOf(l, what);
	const v = page.viewportSize() ?? PHONE;
	assert.ok(
		b.left >= -1 &&
			b.right <= v.width + 1 &&
			b.top >= -1 &&
			b.bottom <= v.height + 1,
		`${what} inside the screen: ${JSON.stringify(b)}`,
	);
}

async function noSideScroll(page: Page, what: string) {
	const m = await page.evaluate(() => ({
		sw: document.documentElement.scrollWidth,
		w: innerWidth,
	}));
	assert.ok(m.sw <= m.w, `${what} scrolls sideways: ${m.sw} > ${m.w}`);
}

/** `l` takes the whole screen under the header. */
async function fillsUnderHeader(page: Page, l: Locator, what: string) {
	const b = await boxOf(l, what);
	const v = page.viewportSize() ?? PHONE;
	near(b.top, (await boxOf(header(page), "header")).bottom, `${what}: top`);
	near(b.bottom, v.height, `${what}: bottom`);
	near(b.left, 0, `${what}: left`);
	near(b.right, v.width, `${what}: right`);
}

/** The wheel brings the last of `list`'s rows onto the screen, not covered. */
async function wheelToLast(page: Page, list: Locator) {
	const rows = list.locator("button.session");
	await waitFor(
		async () => (await rows.count()) === MANY,
		`${MANY} rows in the list`,
	);
	const last = rows.last();
	const height = page.viewportSize()?.height ?? PHONE.height;
	assert.ok(
		(await boxOf(last, "the last row")).top >= height,
		"the last row starts below the screen",
	);
	await list.hover();
	await waitFor(
		async () => {
			await page.mouse.wheel(0, 2000);
			return (await boxOf(last, "the last row")).bottom <= height;
		},
		"the last row scrolled onto the screen",
		5000,
	);
	const onTop = await last.evaluate((e) => {
		const r = e.getBoundingClientRect();
		return e.contains(
			document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
		);
	});
	assert.ok(onTop, "the last row is visible, nothing covers it");
}

/** The phone's runner status toggle, once the page has drawn it. */
async function statusToggle(page: Page) {
	const t = page.locator("fox-runner-status button[aria-expanded]");
	await t.waitFor({ timeout: 5000 }).catch(() => {
		assert.fail("the header has no runner status toggle (aria-expanded)");
	});
	return t;
}
const dot = (toggle: Locator, name: string) =>
	toggle.getByRole("img", { name, exact: true });

/** The dot called `name` is painted with --good or --bad. */
async function assertDot(toggle: Locator, name: string, want: "good" | "bad") {
	await dot(toggle, name).waitFor({ timeout: 5000 });
	const c = await dot(toggle, name).evaluate((e) => {
		const probe = document.createElement("span");
		document.body.append(probe);
		probe.style.color = "var(--good)";
		const good = getComputedStyle(probe).color;
		probe.style.color = "var(--bad)";
		const bad = getComputedStyle(probe).color;
		probe.remove();
		const s = getComputedStyle(e);
		return { good, bad, painted: [s.color, s.backgroundColor] };
	});
	const other = want === "good" ? "bad" : "good";
	assert.ok(
		c.painted.includes(c[want]) && !c.painted.includes(c[other]),
		`${name} is --${want}: ${JSON.stringify(c)}`,
	);
}

/** The header is one row: every control on one line, no taller than a control and its padding. */
async function assertOneLine(page: Page, toggle: Locator, what: string) {
	const boxes = [await boxOf(toggle, "the status toggle")];
	for (const name of TAB_NAMES)
		boxes.push(await boxOf(tabButton(page, name), `tab ${name}`));
	const mid = boxes.map((b) => (b.top + b.bottom) / 2);
	assert.ok(
		Math.max(...mid) - Math.min(...mid) <= 4,
		`${what}: header controls on one line, centres at ${mid.join(", ")}`,
	);
	const tallest = Math.max(...boxes.map((b) => b.height));
	const h = (await boxOf(header(page), "header")).height;
	assert.ok(
		tallest <= 48 && h <= tallest + 24,
		`${what}: header ${h}px high, its tallest control ${tallest}px`,
	);
}

// ---- tests ----

describe("icon-only tabs and the phone layout (FOX-139)", () => {
	for (const [where, size] of [
		["1400px", DESKTOP],
		["390px", PHONE],
	] as const)
		btest(
			`${where}: the seven tabs are icons with no text, named by aria-label and tooltip; a click opens the tab and marks it [FOX-139 AC1]`,
			size,
			async (page) => {
				const tabs = await page.locator("nav.tabs button").all();
				assert.deepEqual(
					await Promise.all(
						tabs.map(async (b) => ({
							text: await shown(b),
							label: await b.getAttribute("aria-label"),
							tooltip: await b.getAttribute("title"),
						})),
					),
					TAB_NAMES.map((name) => ({ text: "", label: name, tooltip: name })),
				);
				const icons = new Set<string>();
				for (const name of TAB_NAMES) {
					const icon = tabButton(page, name).locator("svg");
					assert.ok(await icon.isVisible(), `${name} shows its icon`);
					icons.add(await icon.innerHTML());
					await onScreen(page, tabButton(page, name), `tab ${name}`);
				}
				assert.equal(icons.size, TAB_NAMES.length, "an icon of its own each");
				for (const name of TAB_NAMES) {
					await toTab(page, name);
					await waitFor(
						async () =>
							(await tabButton(page, name).getAttribute("aria-current")) ===
							"page",
						`${name} marked as the open tab`,
						5000,
					);
					assert.equal(
						await page.locator('nav.tabs [aria-current="page"]').count(),
						1,
						"only the open tab is marked",
					);
				}
			},
		);

	btest(
		"390px, two runners online: on every tab the header is one line with a green dot per runner and the 5h percentage of the first agent, and nothing scrolls sideways [FOX-139 AC2]",
		PHONE,
		async (page) => {
			const toggle = await statusToggle(page);
			for (const name of TAB_NAMES) {
				await toTab(page, name);
				await assertDot(toggle, "NOVA online", "good");
				await assertDot(toggle, "Lab online", "good");
				assert.match(await shown(toggle), /66%/, name);
				// Nothing else: no title, names, 7d window or other agent's use.
				assert.doesNotMatch(
					await shown(header(page)),
					/fox|NOVA|Lab|online|7d|33%|41%|12%/,
					name,
				);
				await assertOneLine(page, toggle, name);
				await onScreen(page, toggle, "the status toggle");
				await noSideScroll(page, name);
			}
		},
	);

	btest(
		"390px, NOVA online and Lab offline: the status toggle expands names, states and NOVA's full quota, and collapses again [FOX-139 AC3]",
		PHONE,
		async (page) => {
			await takeOff("lab");
			try {
				const toggle = await statusToggle(page);
				await assertDot(toggle, "NOVA online", "good");
				await assertDot(toggle, "Lab offline", "bad");
				const short = await shown(toggle);
				assert.match(short, /66%/);
				assert.doesNotMatch(short, /41%/, "offline: only the dot");
				assert.equal(await toggle.getAttribute("aria-expanded"), "false");
				assert.doesNotMatch(await shown(header(page)), /NOVA|Lab|7d/);

				await toggle.click();
				assert.equal(await toggle.getAttribute("aria-expanded"), "true");
				const full = await shown(header(page));
				assert.match(full, /NOVA online/);
				assert.match(full, /NOVA claude 5h 66% \(2h\d+m\) · 7d 33% \(3d\d+h\)/);
				assert.match(full, /Lab offline/);
				assert.doesNotMatch(full, /41%|12%/, "no quota for the offline one");
				await noSideScroll(page, "the expanded status");

				await toggle.click();
				assert.equal(await toggle.getAttribute("aria-expanded"), "false");
				assert.doesNotMatch(await shown(header(page)), /NOVA|Lab|7d/);
			} finally {
				await bring("lab");
			}
		},
	);

	btest(
		"390px, more tickets than a screen: the list fills the screen under the header and scrolls to the last one, with no Tickets intro [FOX-139 AC5]",
		PHONE,
		async (page) => {
			await toTab(page, "Tickets");
			await ticketList(page).locator("button.session").first().waitFor();
			await fillsUnderHeader(page, ticketList(page), "the ticket list");
			assert.equal(await ticketsIntro(page).count(), 0, "no Tickets intro");
			await wheelToLast(page, ticketList(page));
			await noSideScroll(page, "Tickets");
		},
	);

	btest(
		"390px, more sessions than a screen: the list fills the screen under the header and scrolls to the last one, with no New chat form [FOX-139 AC6]",
		PHONE,
		async (page) => {
			await toTab(page, "Chat");
			await chatList(page).locator("button.session").first().waitFor();
			await fillsUnderHeader(page, chatList(page), "the chat list");
			assert.equal(await chatForm(page).count(), 0, "no New chat form");
			await wheelToLast(page, chatList(page));
			await noSideScroll(page, "Chat");
		},
	);

	for (const [how, back] of [
		["the List button", (p: Page) => button(chat(p), "List").click()],
		["the browser's back", (p: Page) => p.goBack()],
	] as const)
		btest(
			`390px: + New chat opens the form alone on the screen; ${how} returns to the list [FOX-139 AC7]`,
			PHONE,
			async (page) => {
				await toTab(page, "Chat");
				await newChat(page).click();
				await chatForm(page).waitFor();
				await chatList(page)
					.waitFor({ state: "hidden", timeout: 5000 })
					.catch(() => assert.fail("the list still shows beside the form"));
				await fillsUnderHeader(page, chatForm(page), "the New chat form");
				await noSideScroll(page, "the New chat form");

				await back(page);
				await chatList(page).waitFor({ timeout: 5000 });
				await waitFor(
					async () => (await chatForm(page).count()) === 0,
					"the form closed",
					5000,
				);
				await fillsUnderHeader(page, chatList(page), "the chat list");
				// And it opens again.
				await newChat(page).click();
				await chatForm(page).waitFor({ timeout: 5000 });
			},
		);

	btest(
		"1400px, nothing selected: the list is the left column, the New chat form / the Tickets intro the right one [FOX-139 AC8]",
		DESKTOP,
		async (page) => {
			for (const [name, list, right] of [
				["Chat", chatList(page), chatForm(page)],
				["Tickets", ticketList(page), ticketsIntro(page)],
			] as const) {
				await toTab(page, name);
				await list.locator("button.session").first().waitFor();
				await right.waitFor();
				const top = (await boxOf(header(page), "header")).bottom;
				const l = await boxOf(list, `${name}: the list`);
				const r = await boxOf(right, `${name}: the right column`);
				near(l.left, 0, `${name}: the list on the left`);
				near(r.left, l.right, `${name}: the right column beside the list`);
				assert.ok(r.right - r.left > l.right - l.left, `${name}: wider`);
				await onScreen(page, right, `${name}: the right column`);
				near(l.top, top, `${name}: the list under the header`);
				near(r.top, top, `${name}: the right column under the header`);
				near(l.bottom, DESKTOP.height, `${name}: the list's bottom`);
			}
			assert.match(await shown(header(page)), /^Quick Brown Fox .*NOVA online/);
		},
	);

	btest(
		"390px, the login expired: its message shows and covers neither a tab nor the runner status [FOX-139 AC4]",
		PHONE,
		async (page) => {
			await page.route("**/admin/api/**", (r) => r.fulfill({ status: 401 }));
			try {
				await tabButton(page, "Tickets").click();
				const message = header(page).locator("fox-login-expired");
				await message.getByText("Login expired").waitFor();
				await onScreen(page, message.getByRole("button"), "Log in again");
				const boxes = [
					...(await header(page).getByRole("button").all()),
					message.getByText("Login expired"),
				];
				const at = await Promise.all(boxes.map((l) => boxOf(l, "a control")));
				for (const [i, a] of at.entries())
					for (const b of at.slice(i + 1))
						assert.ok(
							a.right <= b.left + 1 ||
								b.right <= a.left + 1 ||
								a.bottom <= b.top + 1 ||
								b.bottom <= a.top + 1,
							`apart: ${JSON.stringify([a, b])}`,
						);
				await noSideScroll(page, "the header with the login expired");
			} finally {
				await page.unroute("**/admin/api/**");
			}
			// The 401s made on purpose.
			await sleep(200);
			const errors = admin?.errors ?? [];
			const others = errors.filter((e) => !/status of 401/.test(e));
			errors.splice(0, errors.length, ...others);
		},
	);

	btest(
		"390px: back from a chat just started goes to the list, not to the form again [FOX-139 AC7]",
		PHONE,
		async (page) => {
			await toTab(page, "Chat");
			await newChat(page).click();
			await chatForm(page).getByLabel("Runner").selectOption("nova");
			await chatForm(page).locator("textarea").fill("hello");
			await button(chatForm(page), "Start plain chat").click();
			await page.waitForURL((u) => /^#\/chat\/(?!new$)./.test(u.hash));
			await page.goBack();
			await chatList(page).waitFor({ timeout: 5000 });
			assert.equal(new URL(page.url()).hash, TABS.Chat);
			assert.equal(await chatForm(page).count(), 0, "no New chat form");
		},
	);

	// Last: Lab has a new key from here on.
	btest(
		"390px, Lab's key differs from the one remembered: the warning and Trust new key show without expanding [FOX-139 AC4]",
		PHONE,
		async (page) => {
			const { configDir } = pathsOf("lab");
			const old = await loadOrCreateRunnerKey(configDir);
			await takeOff("lab");
			store.remove(old.pub);
			await rm(join(configDir, "runner-key.json"));
			const fresh = await loadOrCreateRunnerKey(configDir);
			store.add(fresh.pub, RUNNERS.lab.name, "lab");
			await bring("lab");
			await page.reload();

			const trust = button(page.locator("fox-runner-status"), "Trust new key");
			const warning = header(page).getByText(
				"The key of Lab differs from the one remembered",
			);
			await trust.waitFor();
			await warning.waitFor();
			const toggle = await statusToggle(page);
			assert.equal(await toggle.getAttribute("aria-expanded"), "false");
			assert.doesNotMatch(
				await shown(header(page)),
				/NOVA online|7d/,
				"the rest stays collapsed",
			);
			await onScreen(page, warning, "the warning");
			await onScreen(page, trust, "Trust new key");
			await noSideScroll(page, "the header with a warning");

			// openAdmin accepts the confirm().
			await trust.click();
			await trust.waitFor({ state: "detached" });
			assert.equal(await warning.count(), 0);
		},
	);
});
