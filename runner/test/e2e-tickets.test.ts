/**
 * FOX-26 end to end: the 工單 tab as <fox-tickets> with <fox-ticket-list>,
 * <fox-ticket-detail>, <fox-ticket-form> and <fox-ticket-new>, in headless
 * Chromium (fixtures/browser.ts). One hub with the ticket store and web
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
import {
	generateSigningKey,
	type Repo,
	signAuthorization,
	type TicketStatus,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import { loadConfig } from "../../hub/src/config.ts";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { ALL_STATUSES } from "../../hub/web/src/ticket-filter.ts";
import { STATUS } from "../../hub/web/src/ticket-util.ts";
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
import {
	msBox,
	msClick,
	msList,
	msMore,
	msOption,
	msPick,
	msRemove,
	msSelected,
	msTags,
	msToggle,
} from "./fixtures/multi-select.ts";
import {
	colorOf as colorOfVar,
	oldTagCount,
	tagLook,
	tagsReady,
} from "./fixtures/tag.ts";
import { prioIcon, STATUS_TAG, shownIds } from "./fixtures/tickets-ui.ts";
import { gitRepo, sleep, tamperTicket, waitFor } from "./fixtures/util.ts";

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
let relay: Relay;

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
	relay = hub.relay;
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
		.getByRole("button", { name: "Tickets", exact: true })
		.click();
	await list(page).waitFor();
}
/** A draft ticket in the test repo; its id. */
const make = (title: string) =>
	tickets.create(
		{
			title,
			repo,
			story: `身為擁有者，我想要${title}。`,
			acceptance: [`Given ${title}, When 看, Then 有`],
		},
		"user",
	).id;
const ms = (page: Page) => list(page).locator("fox-multi-select");
/** The page with no saved filter (the default), list reloaded. */
async function fresh(page: Page) {
	await page.evaluate(() => localStorage.removeItem("fox.ticketFilter"));
	await page.reload();
	await page.locator("nav.tabs").waitFor({ state: "visible" });
	await toTicketsTab(page);
	await ms(page).waitFor();
}
/** The computed colour of `var(name)` in the page. */
const varColor = (page: Page, name: string) =>
	page.evaluate((v) => {
		const probe = document.createElement("span");
		probe.style.color = `var(${v})`;
		document.body.append(probe);
		const c = getComputedStyle(probe).color;
		probe.remove();
		return c;
	}, name);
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
	let c: number;

	btest(
		"three tickets: fox-tickets lists all three; unticking 草稿 hides the drafts and says 另有 N 張被篩掉 [FOX-26 AC1]",
		async (page) => {
			a = tickets.create(spec("第一張草稿"), "user").id;
			b = tickets.create(spec("第二張草稿"), "user").id;
			c = tickets.create(spec("待驗收的"), "user").id;
			tickets.sessionOp(c, "s", "status", { status: "review" });
			await toTicketsTab(page);
			assert.equal(
				await tab(page).evaluate((e) => {
					const k = customElements.get("fox-tickets");
					return !!k && e instanceof k;
				}),
				true,
				"fox-tickets upgraded",
			);
			await waitFor(
				async () => (await shownIds(page)).length === 3,
				"three rows",
			);
			assert.deepEqual(
				[...(await shownIds(page))].sort((x, y) => x - y),
				[a, b, c],
			);
			await row(page, a)
				.filter({ hasText: `FOX-${a} 第一張草稿` })
				.waitFor();
			await row(page, c).filter({ hasText: "In review" }).waitFor();
			assert.equal(await list(page).locator(".filtered").count(), 0);
			await msRemove(list(page).locator("fox-multi-select"), "Draft").click();
			await waitFor(
				async () => (await shownIds(page)).join() === String(c),
				"only the review ticket",
			);
			assert.equal(
				await list(page).locator("p.filtered").textContent(),
				"2 more filtered out",
			);
			// Back as it was, for the tests below (the filter is saved).
			await msToggle(list(page).locator("fox-multi-select"), "Draft");
			await waitFor(
				async () => (await shownIds(page)).length === 3,
				"three rows again",
			);
			assert.equal(await list(page).locator("p.filtered").count(), 0);
		},
	);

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

describe("hash routes in the 工單 tab (FOX-27, FOX-66)", () => {
	const make = (title: string, dependsOn: number[] = []) =>
		tickets.create(
			{
				title,
				repo,
				story: `身為擁有者，我想要${title}。`,
				acceptance: [`Given ${title}, When 看, Then 有`],
				dependsOn,
			},
			"user",
		).id;
	const head = (page: Page, id: number) =>
		detail(page)
			.locator(".chat-head strong")
			.filter({ hasText: new RegExp(`^FOX-${id} `) });
	const hash = (page: Page) => page.evaluate(() => location.hash);

	btest(
		"clicking ticket FOX-N in the list goes to #/tickets/FOX-N; reloading the page still shows FOX-N there [FOX-66 AC5]",
		async (page) => {
			const n = make("#27 重新整理");
			await toTicketsTab(page);
			await row(page, n).click();
			await head(page, n).waitFor();
			assert.equal(await hash(page), `#/tickets/FOX-${n}`);
			await page.reload();
			await head(page, n).waitFor();
			assert.equal(await hash(page), `#/tickets/FOX-${n}`);
			assert.equal(
				await row(page, n).getAttribute("class"),
				"session row active",
			);
			tickets.setStatusByUser(n, "cancelled");
		},
	);

	btest(
		"clicking #N in the list, then the browser's back: the list again, at #/tickets [FOX-27 AC2]",
		async (page) => {
			const n = make("#27 上一頁");
			await page.goto("/admin#/tickets");
			await list(page).waitFor();
			await row(page, n).click();
			await head(page, n).waitFor();
			assert.equal(await hash(page), `#/tickets/FOX-${n}`);
			await page.goBack();
			await detail(page).waitFor({ state: "detached" });
			await tab(page)
				.locator("section.pane.new h2", { hasText: "Tickets" })
				.waitFor();
			assert.equal(await hash(page), "#/tickets");
			assert.equal(await row(page, n).getAttribute("class"), "session row");
			tickets.setStatusByUser(n, "cancelled");
		},
	);

	btest(
		"loading #/tickets/FOX-9999 says 找不到工單 FOX-9999, with a link back to the list [FOX-66 AC4]",
		async (page) => {
			await page.goto("about:blank");
			await page.goto("/admin#/tickets/FOX-9999");
			assert.equal(await hash(page), "#/tickets/FOX-9999");
			const pane = tab(page).locator("section.missing");
			await pane
				.getByRole("heading", { name: "Ticket FOX-9999 not found" })
				.waitFor();
			const back = pane.getByRole("link", { name: "Back to tickets" });
			assert.equal(await back.getAttribute("href"), "#/tickets");
			await back.click();
			await pane.waitFor({ state: "detached" });
			assert.equal(await hash(page), "#/tickets");
			await tab(page)
				.locator("section.pane.new h2", { hasText: "Tickets" })
				.waitFor();
			// The browser logs the hub's 404 for #9999; that one is expected.
			const errs = admin?.errors ?? [];
			const notFound = errs.filter((e) => / 404 /.test(e));
			assert.equal(notFound.length, 1, "one GET of #9999");
			errs.splice(0, errs.length, ...errs.filter((e) => !/ 404 /.test(e)));
		},
	);

	btest(
		"#N's prerequisite is #M: #M's link in #N's detail is #/tickets/FOX-M, and clicking it goes there and shows FOX-M [FOX-66 AC6]",
		async (page) => {
			const m = make("#27 前提");
			const n = make("#27 後續", [m]);
			await page.goto(`/admin#/tickets/FOX-${n}`);
			await head(page, n).waitFor();
			const link = detail(page).locator(".depends a.link");
			assert.equal(await link.getAttribute("href"), `#/tickets/FOX-${m}`);
			await link.click();
			await head(page, m).waitFor();
			assert.equal(await hash(page), `#/tickets/FOX-${m}`);
			assert.equal(
				await row(page, m).getAttribute("class"),
				"session row active",
			);
			// Back is #N again.
			await page.goBack();
			await head(page, n).waitFor();
			tickets.setStatusByUser(n, "cancelled");
			tickets.setStatusByUser(m, "cancelled");
		},
	);

	btest(
		"loading /admin#/tickets/FOX-N shows FOX-N's detail and keeps #/tickets/FOX-N [FOX-66 AC1]",
		async (page) => {
			const n = make("#66 FOX 網址");
			await page.goto("about:blank");
			await page.goto(`/admin#/tickets/FOX-${n}`);
			await head(page, n).waitFor();
			assert.equal(await hash(page), `#/tickets/FOX-${n}`);
			assert.equal(
				await row(page, n).getAttribute("class"),
				"session row active",
			);
			tickets.setStatusByUser(n, "cancelled");
		},
	);

	btest(
		"loading /admin#/tickets/fox-N (lower case) shows FOX-N's detail and rewrites the hash to #/tickets/FOX-N [FOX-66 AC2]",
		async (page) => {
			const n = make("#66 小寫網址");
			await page.goto("about:blank");
			await page.goto(`/admin#/tickets/fox-${n}`);
			await head(page, n).waitFor();
			await waitFor(
				async () => (await hash(page)) === `#/tickets/FOX-${n}`,
				"hash rewritten",
			);
			tickets.setStatusByUser(n, "cancelled");
		},
	);

	btest(
		"loading the old /admin#/tickets/N shows FOX-N at #/tickets/FOX-N, replacing the entry: back never returns to #/tickets/N [FOX-66 AC3]",
		async (page) => {
			const n = make("#66 舊網址");
			// A fresh load of the old form.
			await page.goto("about:blank");
			await page.goto(`/admin#/tickets/${n}`);
			await head(page, n).waitFor();
			await waitFor(
				async () => (await hash(page)) === `#/tickets/FOX-${n}`,
				"hash rewritten on load",
			);
			await page.goBack();
			assert.equal(page.url(), "about:blank", "back leaves the page");
			// Typed into an open page: the list, then the old form.
			await page.goto("/admin#/tickets");
			await list(page).waitFor();
			await page.evaluate((k) => {
				location.hash = `#/tickets/${k}`;
			}, n);
			await head(page, n).waitFor();
			await waitFor(
				async () => (await hash(page)) === `#/tickets/FOX-${n}`,
				"hash rewritten on hashchange",
			);
			await page.goBack();
			await detail(page).waitFor({ state: "detached" });
			assert.equal(await hash(page), "#/tickets");
			tickets.setStatusByUser(n, "cancelled");
		},
	);

	btest(
		"loading /admin#/tickets/x (no ticket id) shows the ticket list, hash unchanged, as before [FOX-66 AC7]",
		async (page) => {
			await page.goto("about:blank");
			await page.goto("/admin#/tickets/x");
			await list(page).waitFor();
			await tab(page)
				.locator("section.pane.new h2", { hasText: "Tickets" })
				.waitFor();
			assert.equal(await detail(page).count(), 0);
			assert.equal(await tab(page).locator("section.missing").count(), 0);
			assert.equal(await hash(page), "#/tickets/x");
		},
	);

	btest(
		"the draft editor has no URL of its own: reloading it shows the ticket's detail (#27)",
		async (page) => {
			const n = make("#27 編輯");
			await page.goto(`/admin#/tickets/FOX-${n}`);
			await head(page, n).waitFor();
			await detail(page).getByRole("button", { name: "Edit" }).click();
			await form(page).waitFor();
			assert.equal(await hash(page), `#/tickets/FOX-${n}`);
			await page.reload();
			await head(page, n).waitFor();
			assert.equal(await form(page).count(), 0);
			tickets.setStatusByUser(n, "cancelled");
		},
	);
});

describe("dark theme only, colors as oklch variables (FOX-28)", () => {
	const THEME = [
		"--bg",
		"--panel",
		"--text",
		"--muted",
		"--line",
		"--accent",
		"--user",
		"--code",
	];
	/** A CSS color as the browser paints it: sRGB 0–255 + alpha, via a canvas. */
	const paint = (loc: Locator, prop: "color" | "backgroundColor") =>
		loc.evaluate((e, p) => {
			const c = document.createElement("canvas");
			c.width = c.height = 1;
			const g = c.getContext("2d", { willReadFrequently: true });
			if (!g) throw new Error("no 2d context");
			g.fillStyle = getComputedStyle(e)[p];
			g.fillRect(0, 0, 1, 1);
			return [...g.getImageData(0, 0, 1, 1).data].join(",");
		}, prop);
	/** WCAG relative luminance of a "r,g,b,a" paint. */
	const luminance = (rgba: string) => {
		const [r, g, b] = rgba
			.split(",")
			.slice(0, 3)
			.map((v) => {
				const c = Number(v) / 255;
				return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
			});
		return 0.2126 * r + 0.7152 * g + 0.0722 * b;
	};
	const setVars = (page: Page, vars: Record<string, string>) =>
		page.evaluate((v) => {
			for (const [k, x] of Object.entries(v))
				document.documentElement.style.setProperty(k, x);
		}, vars);
	const clearVars = (page: Page) =>
		page.evaluate(() => document.documentElement.removeAttribute("style"));

	btest(
		"with the system in light mode, /admin still has a dark background (luminance < 0.3) [FOX-28 AC1]",
		async (page) => {
			await page.emulateMedia({ colorScheme: "light" });
			try {
				await page.goto("/admin#/tickets");
				await page.reload();
				await list(page).waitFor();
				assert.equal(
					await page.evaluate(
						() => matchMedia("(prefers-color-scheme: light)").matches,
					),
					true,
				);
				const body = page.locator("body");
				const bg = await paint(body, "backgroundColor");
				assert.ok(bg.endsWith(",255"), `opaque body background: ${bg}`);
				const l = luminance(bg);
				assert.ok(l < 0.3, `body background luminance ${l}`);
				assert.equal(
					await body.evaluate((e) => getComputedStyle(e).colorScheme),
					"dark",
				);
			} finally {
				await page.emulateMedia({ colorScheme: null });
			}
		},
	);

	btest(
		"changing --accent through the CSSOM changes the primary button, the active tab and their hover colors [FOX-28 AC3]",
		async (page) => {
			await page.goto("/admin#/tickets");
			await list(page).waitFor();
			const primary = list(page).getByRole("button", { name: "+ New ticket" });
			const active = page.locator("nav.tabs button.active");
			assert.equal(await active.getAttribute("aria-label"), "Tickets");
			const away = () => page.mouse.move(0, 0);
			const colors = async () => {
				await away();
				const out = {
					primary: await paint(primary, "backgroundColor"),
					active: await paint(active, "backgroundColor"),
					primaryHover: "",
					activeHover: "",
				};
				await primary.hover();
				out.primaryHover = await paint(primary, "backgroundColor");
				await active.hover();
				out.activeHover = await paint(active, "backgroundColor");
				await away();
				return out;
			};
			try {
				const before = await colors();
				assert.notEqual(before.primaryHover, before.primary, "a hover shade");
				assert.notEqual(before.activeHover, before.active, "a hover shade");
				await setVars(page, { "--accent": "oklch(0.62 0.2 30)" });
				const after = await colors();
				for (const k of Object.keys(before) as (keyof typeof before)[])
					assert.notEqual(after[k], before[k], `${k} follows --accent`);
				assert.notEqual(after.primaryHover, after.primary);
			} finally {
				await clearVars(page);
			}
		},
	);

	btest(
		"changing every theme variable through the CSSOM leaves .bad text and the high priority icon as they were [FOX-28 AC4]",
		async (page) => {
			const m = tickets.create(
				{
					title: "#28 取消的前提",
					repo,
					story: "身為擁有者，我想要前提。",
					acceptance: ["Given 前提, When 看, Then 有"],
				},
				"user",
			).id;
			tickets.setStatusByUser(m, "cancelled");
			const n = tickets.create(
				{
					title: "#28 高優先度",
					repo,
					story: "身為擁有者，我想要高優先度。",
					acceptance: ["Given 高, When 看, Then 有"],
					dependsOn: [m],
					priority: "high",
				},
				"user",
			).id;
			try {
				await page.goto("/admin#/tickets");
				await list(page).waitFor();
				await toTicketsTab(page);
				const bad = row(page, n).locator("span.sub.bad");
				const high = prioIcon(row(page, n), "High");
				await bad
					.filter({ hasText: `Prerequisite FOX-${m} was cancelled` })
					.waitFor();
				await high.waitFor();
				const look = async () => ({
					bad: await paint(bad, "color"),
					high: await paint(high, "color"),
					body: await paint(page.locator("body"), "backgroundColor"),
				});
				const before = await look();
				await setVars(
					page,
					Object.fromEntries(
						THEME.map((v, i) => [v, `oklch(0.${5 + (i % 4)} 0.15 ${i * 45})`]),
					),
				);
				const after = await look();
				assert.notEqual(after.body, before.body, "the theme did change");
				assert.equal(after.bad, before.bad, ".bad text");
				assert.equal(after.high, before.high, "the high icon");
			} finally {
				await clearVars(page);
				tickets.setStatusByUser(n, "cancelled");
			}
		},
	);
});

describe("the 工單 status filter as <fox-multi-select> (FOX-52)", () => {
	let draft: number;
	let done: number;
	let cancelled: number;
	const ids = (want: (t: { status: string }) => boolean) =>
		tickets
			.list()
			.filter(want)
			.map((t) => t.id)
			.sort((x, y) => x - y);
	const shownSorted = async (page: Page) =>
		[...(await shownIds(page))].sort((x, y) => x - y);
	const untilShown = (page: Page, want: number[], what: string) =>
		waitFor(
			async () =>
				JSON.stringify(await shownSorted(page)) === JSON.stringify(want),
			what,
		);

	before(() => {
		draft = make("#52 草稿");
		done = make("#52 完成");
		tickets.sessionOp(done, "s52", "status", { status: "review" });
		tickets.setStatusByUser(done, "done");
		cancelled = make("#52 取消");
		tickets.setStatusByUser(cancelled, "cancelled");
	});
	after(async () => {
		if (!admin) return;
		await fresh(admin.page);
	});

	btest(
		"default filter: the status filter is one fox-multi-select showing 草稿, 已核准, 進行中 and 「+3」; no status checkbox on the page [FOX-52 AC1] [FOX-57 AC5]",
		async (page) => {
			await fresh(page);
			assert.equal(await ms(page).count(), 1);
			assert.equal(
				await ms(page).evaluate((e) => {
					const k = customElements.get("fox-multi-select");
					return !!k && e instanceof k;
				}),
				true,
				"fox-multi-select upgraded",
			);
			assert.deepEqual(await msTags(ms(page)), [
				"Draft",
				"Approved",
				"Running",
			]);
			assert.equal(await msMore(ms(page)), "+3");
			assert.equal(
				await page.locator('fox-tickets input[type="checkbox"]').count(),
				0,
			);
			assert.equal(await list(page).locator("label.check").count(), 0);
			assert.deepEqual(await msSelected(ms(page)), [
				"Draft",
				"Approved",
				"Running",
				"Blocked",
				"In review",
				"Manual steps",
			]);
			const open = (t: { status: string }) =>
				t.status !== "done" && t.status !== "cancelled";
			await untilShown(page, ids(open), "the open tickets");
		},
	);

	btest(
		"open the selector and pick 完成: the list stays open, 完成 is ticked, 「+4」, done tickets show at once; still so after a reload [FOX-52 AC2] [FOX-57 AC5]",
		async (page) => {
			await fresh(page);
			await msPick(ms(page), "Done");
			assert.equal(await msList(ms(page)).isVisible(), true, "still open");
			assert.equal(
				await msOption(ms(page), "Done").getAttribute("aria-selected"),
				"true",
			);
			assert.equal(await msMore(ms(page)), "+4");
			const want = ids((t) => t.status !== "cancelled");
			assert.ok(want.includes(done));
			await untilShown(page, want, "done tickets too");
			await page.reload();
			await page.locator("nav.tabs").waitFor({ state: "visible" });
			await toTicketsTab(page);
			await ms(page).waitFor();
			assert.deepEqual(await msSelected(ms(page)), [
				"Draft",
				"Approved",
				"Running",
				"Blocked",
				"In review",
				"Manual steps",
				"Done",
			]);
			assert.equal(await msMore(ms(page)), "+4");
			await untilShown(page, want, "done tickets after the reload");
		},
	);

	btest(
		"the 草稿 tag's ×: 草稿 leaves the choice, draft tickets leave the list, and the list does not open [FOX-52 AC3] [FOX-57 AC5]",
		async (page) => {
			await fresh(page);
			await row(page, draft).waitFor();
			assert.equal(await msList(ms(page)).isVisible(), false);
			await msRemove(ms(page), "Draft").click();
			await row(page, draft).waitFor({ state: "detached" });
			assert.deepEqual(await msTags(ms(page)), [
				"Approved",
				"Running",
				"Blocked",
			]);
			assert.equal(await msMore(ms(page)), "+2");
			assert.equal(await msList(ms(page)).isVisible(), false, "not opened");
			await untilShown(
				page,
				ids((t) => !["draft", "done", "cancelled"].includes(t.status)),
				"no drafts",
			);
		},
	);

	btest(
		"removing every chosen status shows every ticket (done and cancelled too) with no 被篩掉 note; still so after a reload [FOX-52 AC4] [FOX-57 AC5]",
		async (page) => {
			await fresh(page);
			for (;;) {
				const [first] = await msTags(ms(page));
				if (!first) break;
				await msRemove(ms(page), first).click();
			}
			assert.deepEqual(await msSelected(ms(page)), []);
			assert.equal(await msMore(ms(page)), "");
			const all = ids(() => true);
			assert.ok(all.includes(done) && all.includes(cancelled));
			await untilShown(page, all, "every ticket");
			assert.equal(await list(page).locator("p.filtered").count(), 0);
			await page.reload();
			await page.locator("nav.tabs").waitFor({ state: "visible" });
			await toTicketsTab(page);
			await ms(page).waitFor();
			assert.deepEqual(await msTags(ms(page)), []);
			assert.deepEqual(await msSelected(ms(page)), []);
			await untilShown(
				page,
				ids(() => true),
				"every ticket after a reload",
			);
			assert.equal(await list(page).locator("p.filtered").count(), 0);
		},
	);

	btest(
		"an open selector closes on a click outside and on Esc; Tab to it and Enter opens it, ↑↓ move, Space / Enter toggle the current option [FOX-52 AC5] [FOX-57 AC5]",
		async (page) => {
			await fresh(page);
			const m = ms(page);
			await msClick(m);
			await msList(m).waitFor();
			await page.locator("header h1").click();
			await msList(m).waitFor({ state: "hidden" });
			await msClick(m);
			await msList(m).waitFor();
			await page.keyboard.press("Escape");
			await msList(m).waitFor({ state: "hidden" });
			// Tab from the control before it.
			// (no auto-start button in the lines since FOX-105)
			await list(page)
				.getByRole("button", { name: "+ New ticket", exact: true })
				.focus();
			await page.keyboard.press("Tab");
			assert.equal(
				await msBox(m).evaluate(
					(e) => (e.getRootNode() as Document | ShadowRoot).activeElement === e,
				),
				true,
				"Tab reaches the selector",
			);
			await page.keyboard.press("Enter");
			await msList(m).waitFor();
			const current = () =>
				m.locator("[role=option].active .ms-label").textContent();
			assert.equal(await current(), "Draft");
			await page.keyboard.press("ArrowDown");
			assert.equal(await current(), "Approved");
			await page.keyboard.press("Space");
			assert.equal(
				await msOption(m, "Approved").getAttribute("aria-selected"),
				"false",
			);
			assert.equal(await msList(m).isVisible(), true, "still open");
			await page.keyboard.press("ArrowUp");
			assert.equal(await current(), "Draft");
			await page.keyboard.press("Enter");
			assert.deepEqual(await msSelected(m), [
				"Running",
				"Blocked",
				"In review",
				"Manual steps",
			]);
			await page.keyboard.press("ArrowDown");
			await page.keyboard.press("Enter");
			assert.deepEqual(await msSelected(m), [
				"Approved",
				"Running",
				"Blocked",
				"In review",
				"Manual steps",
			]);
			await page.keyboard.press("Escape");
			await msList(m).waitFor({ state: "hidden" });
			assert.equal(
				await msBox(m).evaluate(
					(e) => (e.getRootNode() as Document | ShadowRoot).activeElement === e,
				),
				true,
				"the focus stays on the selector",
			);
			// Tab away from an open list closes it.
			await page.keyboard.press("Enter");
			await msList(m).waitFor();
			await page.keyboard.press("Tab");
			await msList(m).waitFor({ state: "hidden" });
		},
	);
});

describe("<fox-multi-select> in a shadow root (FOX-57)", () => {
	/** The 對話 tab's 狀態 filter. */
	const chatMs = (page: Page) =>
		page.locator("fox-chat fox-session-list fox-multi-select");
	/** Waits until the shadow root's stylesheets (multi-select.css, listbox.css) have loaded. */
	const sheetLoaded = (m: Locator) =>
		m.evaluate((e) => {
			const links = [
				...(e.shadowRoot?.querySelectorAll<HTMLLinkElement>(
					"link[rel=stylesheet]",
				) ?? []),
			];
			if (!links.length) throw new Error("no <link> in the shadow root");
			return Promise.all(
				links.map(
					(link) =>
						new Promise<void>((done) => {
							if (link.sheet) done();
							else link.addEventListener("load", () => done(), { once: true });
						}),
				),
			).then(() => {});
		});
	/** The computed colour of the ✓ of option `label`. */
	const checkColor = (m: Locator, label: string) =>
		msOption(m, label)
			.locator(".lb-check")
			.evaluate((e) => getComputedStyle(e).color);

	after(async () => {
		if (!admin) return;
		await admin.page.evaluate(() =>
			document.documentElement.style.removeProperty("--accent"),
		);
		await fresh(admin.page);
	});

	btest(
		"the 工單 and 對話 status filters each have an open shadow root holding .ms-box and the option list; document.querySelector('.ms-box') finds nothing [FOX-57 AC1]",
		async (page) => {
			await fresh(page);
			const inside = (m: Locator) =>
				m.evaluate((e) => ({
					mode: e.shadowRoot?.mode,
					box: !!e.shadowRoot?.querySelector(".ms-box[role=combobox]"),
					list: !!e.shadowRoot?.querySelector(
						"fox-listbox.ms-list[role=listbox]",
					),
					light: e.querySelector(".ms-box, .ms-list"),
				}));
			const want = { mode: "open", box: true, list: true, light: null };
			assert.deepEqual(await inside(ms(page)), want, "Tickets");
			const lightBox = () =>
				page.evaluate(() => document.querySelector(".ms-box"));
			assert.equal(await lightBox(), null, "Tickets");
			await page.evaluate(() => {
				location.hash = "#/chat";
			});
			await chatMs(page).waitFor();
			assert.deepEqual(await inside(chatMs(page)), want, "Chat");
			assert.equal(await lightBox(), null, "Chat");
		},
	);

	btest(
		"its styles come from a <link> to the versioned /admin/assets/<v>/multi-select.css inside the shadow root; app.css has no .ms- rule; no CSP violation [FOX-57 AC2]",
		async (page) => {
			await fresh(page);
			const m = ms(page);
			await sheetLoaded(m);
			const got = await m.evaluate((e) => {
				const link = e.shadowRoot?.querySelector<HTMLLinkElement>(
					'link[href$="/multi-select.css"]',
				);
				const app = document.querySelector<HTMLLinkElement>(
					'link[rel=stylesheet][href$="/app.css"]',
				);
				return {
					links: e.shadowRoot?.querySelectorAll("link").length,
					rel: link?.rel,
					href: link ? new URL(link.href).pathname : "",
					app: app ? new URL(app.href).pathname : "",
					rules: link?.sheet?.cssRules.length ?? 0,
					display: getComputedStyle(
						e.shadowRoot?.querySelector(".ms-box") as Element,
					).display,
				};
			});
			assert.equal(got.links, 2, "multi-select.css and listbox.css (FOX-92)");
			assert.equal(got.rel, "stylesheet");
			const v = /^\/admin\/assets\/([^/]+)\/app\.css$/.exec(got.app)?.[1];
			assert.ok(v, got.app);
			assert.equal(got.href, `/admin/assets/${v}/multi-select.css`);
			assert.ok(got.rules > 0, "the sheet loaded");
			assert.equal(got.display, "flex", "the box laid out by that sheet");
			const css = await page.evaluate(async (u) => {
				const r = await fetch(u);
				return { status: r.status, text: await r.text() };
			}, got.href);
			assert.equal(css.status, 200);
			assert.match(css.text, /\.ms-box/);
			const app = await page.evaluate(async (u) => {
				return (await fetch(u)).text();
			}, got.app);
			assert.doesNotMatch(app, /\.ms-/, "no .ms- rule left in app.css");
			// btest checks the page logged no error (CSP violations included).
		},
	);

	btest(
		"with :root's --accent set to another oklch value, the ✓ of an option ticked after it takes the new colour [FOX-57 AC3]",
		async (page) => {
			await fresh(page);
			const m = ms(page);
			await sheetLoaded(m);
			await msPick(m);
			const before = await checkColor(m, "Draft");
			await page.evaluate(() =>
				document.documentElement.style.setProperty(
					"--accent",
					"oklch(0.62 0.21 25)",
				),
			);
			await msOption(m, "Done").click();
			assert.equal(
				await msOption(m, "Done").getAttribute("aria-selected"),
				"true",
			);
			const after = await checkColor(m, "Done");
			assert.notEqual(after, before, "the colour followed --accent");
			assert.equal(after, await varColor(page, "--accent"));
			await page.evaluate(() =>
				document.documentElement.style.removeProperty("--accent"),
			);
			assert.equal(await checkColor(m, "Done"), before);
		},
	);

	btest(
		"open: a click on an option toggles it and the list stays open; a click elsewhere on the page, Esc, or Tab away closes it [FOX-57 AC4]",
		async (page) => {
			await fresh(page);
			const m = ms(page);
			await msPick(m);
			await msOption(m, "Done").click();
			assert.equal(
				await msOption(m, "Done").getAttribute("aria-selected"),
				"true",
			);
			assert.equal(await msList(m).isVisible(), true, "still open");
			await msOption(m, "Done").click();
			assert.equal(
				await msOption(m, "Done").getAttribute("aria-selected"),
				"false",
			);
			assert.equal(await msList(m).isVisible(), true, "still open");
			// A tag's × is inside the element too: the list stays open.
			await msRemove(m, "Draft").click();
			assert.equal(await msList(m).isVisible(), true, "still open after ×");
			await page.locator("header h1").click();
			await msList(m).waitFor({ state: "hidden" });
			await msPick(m);
			await page.keyboard.press("Escape");
			await msList(m).waitFor({ state: "hidden" });
			await msPick(m);
			await page.keyboard.press("Tab");
			await msList(m).waitFor({ state: "hidden" });
		},
	);
});

describe("ticket status as a coloured tag (FOX-49)", () => {
	const VAR: Record<TicketStatus, string> = {
		draft: "--syn-kw",
		ready: "--fresh",
		running: "--run",
		blocked: "--bad",
		review: "--ask",
		done: "--good",
		cancelled: "--muted",
	};
	const id: Partial<Record<TicketStatus, number>> = {};
	/** Moves ticket `n` to `to` through the store, then the hub pushes {t:"tickets"}. */
	async function moveTo(n: number, to: TicketStatus) {
		if (to === "ready") {
			const t = tickets.get(n);
			assert.ok(t);
			const auth = await signAuthorization(await generateSigningKey(), t);
			tickets.setStatusByUser(n, "ready", undefined, auth);
		} else if (to === "running" || to === "review")
			tickets.sessionOp(n, "s49", "status", { status: to });
		else if (to === "blocked")
			tickets.sessionOp(n, "s49", "blocker", { where: "w", need: "n" });
		else tickets.setStatusByUser(n, to);
		relay.ticketChanged(n);
	}
	const colorOf = (l: Locator) => l.evaluate((e) => getComputedStyle(e).color);
	const rowSub = (page: Page, n: number) =>
		row(page, n).locator("span.sub").first();
	/** The text after the tag in a sub line. */
	const rest = (sub: Locator) =>
		sub.evaluate((e) =>
			[...e.childNodes]
				.filter((c) => !(c instanceof Element && c.matches("fox-tag")))
				.map((c) => c.textContent)
				.join(""),
		);
	/** `sub`'s second child, after the repo tag (FOX-239), is a <fox-tag> (FOX-60; span.tag.tag-<st> before) saying its label, coloured var(VAR[st]). */
	async function expectTag(page: Page, sub: Locator, st: TicketStatus) {
		const tag = sub.locator("> fox-tag:nth-child(2)").filter({
			hasText: new RegExp(`^${STATUS[st]}$`),
		});
		await tag.waitFor();
		await tagsReady(page);
		assert.equal(await tag.textContent(), STATUS[st]);
		const color = await colorOf(tag);
		assert.equal(color, await varColor(page, VAR[st]), st);
		return color;
	}

	/** Marks the page; the returned check says it was not reloaded since. */
	async function noReload(page: Page) {
		await page.evaluate(() => {
			(window as unknown as { fox49: boolean }).fox49 = true;
		});
		return async () =>
			assert.equal(
				await page.evaluate(
					() => (window as unknown as { fox49?: boolean }).fox49,
				),
				true,
				"no reload",
			);
	}

	before(async () => {
		for (const st of ALL_STATUSES) {
			const n = make(`#49 ${STATUS[st]}`);
			id[st] = n;
			if (st === "draft") continue;
			const via = { done: "review", blocked: "running" } as const;
			if (st === "done" || st === "blocked") await moveTo(n, via[st]);
			await moveTo(n, st);
		}
	});
	after(async () => {
		if (!admin) return;
		await fresh(admin.page);
	});

	btest(
		"a running ticket's row: its sub line starts with span.tag.tag-running 「進行中」, then the rest, no priority text [FOX-49 AC1]",
		async (page) => {
			await toTicketsTab(page);
			const n = id.running as number;
			const sub = rowSub(page, n);
			await expectTag(page, sub, "running");
			// A light ticket has nothing more to say (its priority is an icon, FOX-237).
			assert.equal((await rest(sub)).trim(), "");
		},
	);

	btest(
		"one ticket per status (done / cancelled through the filter): each row has tag-<status> with its label, coloured --syn-kw, --fresh, --run, --bad, --ask, --good, --muted, all seven different [FOX-49 AC2]",
		async (page) => {
			await fresh(page);
			await msToggle(ms(page), "Done", "Cancelled");
			const colors: string[] = [];
			for (const st of ALL_STATUSES) {
				colors.push(await expectTag(page, rowSub(page, id[st] as number), st));
			}
			assert.equal(new Set(colors).size, 7, colors.join(" | "));
		},
	);

	btest(
		'a running ticket turns review (the hub pushes {t:"tickets"}): the same row\'s tag becomes tag-review 「待驗收」 in --ask, no reload [FOX-49 AC3]',
		async (page) => {
			await toTicketsTab(page);
			const n = make("#49 running → review");
			await moveTo(n, "running");
			const sub = rowSub(page, n);
			await expectTag(page, sub, "running");
			const rowHandle = await row(page, n).elementHandle();
			const notReloaded = await noReload(page);
			await moveTo(n, "review");
			await expectTag(page, sub, "review");
			await notReloaded();
			assert.equal(
				await rowHandle?.evaluate((e) => e.isConnected),
				true,
				"the same row",
			);
		},
	);

	btest(
		"a blocked ticket: its tag is tag-blocked in --bad; the rest of its sub line has the colour of other rows' (not --bad) [FOX-49 AC4]",
		async (page) => {
			await toTicketsTab(page);
			const blocked = rowSub(page, id.blocked as number);
			await expectTag(page, blocked, "blocked");
			const other = rowSub(page, id.running as number);
			await other.waitFor();
			const bad = await varColor(page, "--bad");
			const c = await colorOf(blocked);
			assert.notEqual(c, bad);
			assert.equal(c, await colorOf(other));
			assert.equal(
				await blocked.evaluate((e) => e.classList.contains("bad")),
				false,
			);
		},
	);

	btest(
		"a review ticket's detail: the sub line under the title starts with tag-review 「待驗收」 in --ask, then weight, repo; once done (hint pushed) it is tag-done 「完成」 in --good, no reload [FOX-49 AC5]",
		async (page) => {
			const n = make("#49 detail");
			await moveTo(n, "running");
			await moveTo(n, "review");
			await page.evaluate((k) => {
				location.hash = `#/tickets/FOX-${k}`;
			}, n);
			const sub = detail(page).locator(".chat-head span.sub");
			await expectTag(page, sub, "review");
			const tail = await rest(sub);
			assert.match(tail, /^\s*Light · /);
			assert.ok(tail.includes(repo), "the repo");
			const notReloaded = await noReload(page);
			await moveTo(n, "done");
			await expectTag(page, sub, "done");
			await notReloaded();
		},
	);

	describe("<fox-tag> in the 工單 tab (FOX-60)", () => {
		/** A draft ticket with one criterion per e2e state and one followup per kind. */
		function richTicket() {
			const n = tickets.create(
				{
					title: "tag 樣式",
					repo,
					story: "身為擁有者，我想要 tag。",
					acceptance: ["Given a, Then 通過", "Given b, Then 失敗", "Given c"],
				},
				"user",
			).id;
			// A draft: a running one would count toward NOVA's limit, which later tests read.
			tamper(n, (t) => {
				const ac = t.acceptance as { e2e: string }[];
				ac[0].e2e = "passing";
				ac[1].e2e = "failing";
				t.followups = (["existing", "unfinished"] as const).map((kind, i) => ({
					id: `F${i + 1}`,
					title: `後續 ${kind}`,
					note: "記一下",
					kind,
					by: "s60",
					createdAt: new Date().toISOString(),
				}));
			});
			return n;
		}
		const openDetail = async (page: Page, n: number) => {
			await page.evaluate((k) => {
				location.hash = `#/tickets/FOX-${k}`;
			}, n);
			await detail(page).locator("ul.criteria li").first().waitFor();
			await detail(page).locator(".followup").first().waitFor();
			await tagsReady(page);
		};
		const crit = (page: Page, i: number) =>
			detail(page).locator("ul.criteria > li").nth(i).locator("> fox-tag");
		const kindTag = (page: Page, id: string) =>
			detail(page).locator(`.followup[data-followup="${id}"] strong > fox-tag`);

		after(async () => {
			if (!admin) return;
			await admin.page.evaluate(() =>
				document.documentElement.style.removeProperty("--run"),
			);
		});

		btest(
			"list rows, the detail's status, the criteria's e2e marks and the followups' kinds are <fox-tag>s with an open shadow root; no .tag, .badge or .runner-tag left in the document [FOX-60 AC1]",
			async (page) => {
				const n = richTicket();
				await fresh(page);
				await msToggle(ms(page), "Done", "Cancelled");
				await rowSub(page, n).locator(`> ${STATUS_TAG}`).waitFor();
				await tagsReady(page);
				const rows = list(page).locator("button.session span.sub > fox-tag");
				assert.ok((await rows.count()) >= 8, "a tag per row");
				for (const l of await rows.all()) {
					const t = await tagLook(l);
					assert.equal(t.name, "fox-tag");
					assert.equal(t.mode, "open");
				}
				assert.equal(await oldTagCount(page), 0, "list");
				await openDetail(page, n);
				const shown = [
					detail(page).locator(`.chat-head span.sub > ${STATUS_TAG}`),
					crit(page, 0),
					crit(page, 1),
					crit(page, 2),
					kindTag(page, "F1"),
					kindTag(page, "F2"),
				];
				for (const l of shown) assert.equal((await tagLook(l)).mode, "open");
				assert.equal(await oldTagCount(page), 0, "detail");
			},
		);

		btest(
			"every ticket status keeps its text, colour and border colour (--syn-kw, --fresh, --run, --bad, --ask, --good, --muted); e2e 通過 / 失敗 keep --good / --bad, 未測 its line's colour with a --line border; a followup kind keeps its line's colour [FOX-60 AC2]",
			async (page) => {
				await fresh(page);
				await msToggle(ms(page), "Done", "Cancelled");
				await tagsReady(page);
				for (const st of ALL_STATUSES) {
					const tag = rowSub(page, id[st] as number).locator(`> ${STATUS_TAG}`);
					await tag.waitFor();
					await tagsReady(page);
					const t = await tagLook(tag);
					const want = await colorOfVar(page, VAR[st]);
					assert.equal(t.text, STATUS[st], st);
					assert.equal(t.color, want, `${st} colour`);
					assert.equal(t.border, want, `${st} border`);
					assert.equal(t.borderWidth, "1px", `${st} border width`);
				}
				const n = richTicket();
				await openDetail(page, n);
				const good = await colorOfVar(page, "--good");
				const bad = await colorOfVar(page, "--bad");
				const p = await tagLook(crit(page, 0));
				assert.deepEqual([p.text, p.color, p.border], ["Passing", good, good]);
				const f = await tagLook(crit(page, 1));
				assert.deepEqual([f.text, f.color, f.border], ["Failing", bad, bad]);
				const u = await tagLook(crit(page, 2));
				const li = await detail(page)
					.locator("ul.criteria > li")
					.nth(2)
					.evaluate((e) => getComputedStyle(e).color);
				assert.deepEqual(
					[u.text, u.color, u.border],
					["Not run", li, await colorOfVar(page, "--line")],
				);
				for (const [fid, text] of [
					["F1", "Pre-existing"],
					["F2", "Unfinished"],
				]) {
					const k = await tagLook(kindTag(page, fid));
					const strong = await detail(page)
						.locator(`.followup[data-followup="${fid}"] strong`)
						.evaluate((e) => getComputedStyle(e).color);
					assert.deepEqual([k.text, k.color, k.border], [text, strong, strong]);
				}
			},
		);

		btest(
			"with :root's --run set to another oklch value, a tone=run <fox-tag> (a running ticket's) takes the new colour [FOX-60 AC3]",
			async (page) => {
				await toTicketsTab(page);
				const tag = rowSub(page, id.running as number).locator(
					`> ${STATUS_TAG}`,
				);
				await tag.waitFor();
				await tagsReady(page);
				assert.equal(await tag.getAttribute("tone"), "run");
				const before = (await tagLook(tag)).color;
				assert.equal(before, await colorOfVar(page, "--run"));
				await page.evaluate(() =>
					document.documentElement.style.setProperty(
						"--run",
						"oklch(0.62 0.21 25)",
					),
				);
				const after = (await tagLook(tag)).color;
				assert.notEqual(after, before, "the colour followed --run");
				assert.equal(after, await colorOfVar(page, "oklch(0.62 0.21 25)"));
				await page.evaluate(() =>
					document.documentElement.style.removeProperty("--run"),
				);
				assert.equal((await tagLook(tag)).color, before);
			},
		);

		/** The tags in the 工單 status filter's box (inside its shadow root). */
		const boxTags = (page: Page) =>
			ms(page).evaluate((e) =>
				[...(e.shadowRoot?.querySelectorAll(".ms-box > fox-tag") ?? [])].map(
					(t) => ({
						text: t.textContent,
						removable: t.hasAttribute("removable"),
						mode: t.shadowRoot?.mode,
						x: t.shadowRoot
							?.querySelector("button use")
							?.getAttribute("href")
							?.split("#")[1],
					}),
				),
			);

		btest(
			"the 工單 status filter's box shows each chosen value as a removable <fox-tag> in its shadow root, 「+N」 as before; filled with --hover, no border, a --muted × [FOX-60 AC5]",
			async (page) => {
				await fresh(page);
				const m = ms(page);
				// The default filter: every status but 完成 and 取消.
				await tagsReady(page);
				assert.deepEqual(await boxTags(page), [
					{ text: "Draft", removable: true, mode: "open", x: "x" },
					{ text: "Approved", removable: true, mode: "open", x: "x" },
					{ text: "Running", removable: true, mode: "open", x: "x" },
				]);
				assert.deepEqual(await msTags(m), ["Draft", "Approved", "Running"]);
				assert.equal(await msMore(m), "+3");
				const tag = m.locator("fox-tag").first();
				const t = await tagLook(tag);
				assert.equal(t.background, await colorOfVar(page, "--hover"));
				assert.equal(t.borderWidth, "0px", "no border");
				const x = await msRemove(m, "Draft").evaluate(
					(e) => getComputedStyle(e).color,
				);
				assert.equal(x, await colorOfVar(page, "--muted"));
			},
		);

		btest(
			"a click on a box tag's ×, or Enter / Space on the focused ×, removes that value, fires fox-multi-change with the rest and leaves the list closed [FOX-60 AC6]",
			async (page) => {
				await fresh(page);
				const m = ms(page);
				await m.evaluate((e) => {
					const w = window as unknown as { fox60: string[][] };
					w.fox60 = [];
					e.addEventListener("fox-multi-change", (ev) =>
						w.fox60.push((ev as CustomEvent<string[]>).detail),
					);
				});
				const fired = () =>
					page.evaluate(
						() => (window as unknown as { fox60: string[][] }).fox60,
					);
				await msRemove(m, "Draft").click();
				assert.deepEqual(await msSelected(m), [
					"Approved",
					"Running",
					"Blocked",
					"In review",
					"Manual steps",
				]);
				assert.deepEqual(await msTags(m), ["Approved", "Running", "Blocked"]);
				assert.equal(await msMore(m), "+2");
				assert.equal(await msList(m).isVisible(), false, "closed after click");
				await msRemove(m, "Approved").focus();
				await page.keyboard.press("Enter");
				assert.deepEqual(await msSelected(m), [
					"Running",
					"Blocked",
					"In review",
					"Manual steps",
				]);
				assert.equal(await msList(m).isVisible(), false, "closed after Enter");
				await msRemove(m, "Running").focus();
				await page.keyboard.press(" ");
				assert.deepEqual(await msSelected(m), [
					"Blocked",
					"In review",
					"Manual steps",
				]);
				assert.equal(await msList(m).isVisible(), false, "closed after Space");
				assert.equal((await fired()).length, 3);
				assert.deepEqual((await fired()).at(-1), [
					"blocked",
					"review",
					"manual",
				]);
				// The list filters on the new value.
				const shown = await shownIds(page);
				assert.ok(shown.includes(id.blocked as number));
				assert.ok(!shown.includes(id.running as number));
				// Keys on a focused × other than Enter / Space do not open the list either.
				await msRemove(m, "Blocked").focus();
				await page.keyboard.press("ArrowDown");
				assert.equal(await msList(m).isVisible(), false, "closed after ↓");
				// A click on a tag's label (not its ×) opens the list with the box focused.
				await m
					.locator("fox-tag")
					.first()
					.click({ position: { x: 6, y: 4 } });
				await msList(m).waitFor();
				assert.equal(
					await msBox(m).evaluate(
						(e) => (e.getRootNode() as ShadowRoot).activeElement === e,
					),
					true,
					"the box has the focus",
				);
				await page.keyboard.press("Escape");
				await msList(m).waitFor({ state: "hidden" });
			},
		);
	});
});

/** A ticket's stored doc changed behind the store's back, then the page told. */
function tamper(id: number, f: (t: Record<string, unknown>) => void) {
	tamperTicket(join(tmp, "tickets.db"), id, (t) =>
		f(t as unknown as Record<string, unknown>),
	);
	relay.ticketChanged(id);
}

describe("ticket ids shown as FOX-N", () => {
	const noHashId = async (l: Locator, what: string) => {
		const text = ((await l.textContent()) ?? "").replace(
			/#\/tickets\/\d+/g,
			"",
		);
		assert.doesNotMatch(text, /#\d/, `${what}: ${text}`);
	};
	/** Owner API call that is expected to fail; its status and error text. */
	async function apiFails(method: string, path: string, body: unknown) {
		const res = await fetch(`${http}/admin/api/tickets${path}`, {
			method,
			headers: {
				...(await ownerHeaders()),
				"X-Fox": "1",
				"Content-Type": "application/json",
			},
			body: JSON.stringify(body),
		});
		assert.equal(res.ok, false, `${method} ${path} should fail`);
		return { status: res.status, error: (await res.json()).error as string };
	}

	btest(
		"list row, detail, 前提 list and links, 等…完成, cancelled 前提, 已轉成 link, the editor and 找不到工單 all say FOX-<id>, never #<id> [FOX-62 AC1]",
		async (page) => {
			const pre = make("編號的前提");
			const gone = make("取消的前提");
			tickets.setStatusByUser(gone, "cancelled");
			const into = make("後續變成的");
			const n = make("編號顯示");
			await api("POST", `/${n}/depends`, { dependsOn: [pre, gone] });
			tamper(n, (t) => {
				t.followups = [
					{
						id: "F1",
						title: "後續",
						note: "記一下",
						kind: "existing",
						by: "s62",
						createdAt: new Date().toISOString(),
						convertedTo: into,
					},
				];
			});
			const waiting = make("等前提的");
			await api("POST", `/${waiting}/depends`, { dependsOn: [pre] });
			const w = tickets.get(waiting);
			assert.ok(w);
			tickets.setStatusByUser(
				waiting,
				"ready",
				undefined,
				await signAuthorization(await generateSigningKey(), w),
			);
			await fresh(page);

			// The list.
			const r = row(page, n);
			await r.filter({ hasText: `FOX-${n} 編號顯示` }).waitFor();
			await r.filter({ hasText: `FOX-${pre} (Draft)` }).waitFor();
			await r
				.filter({ hasText: `Prerequisite FOX-${gone} was cancelled` })
				.waitFor();
			await noHashId(r, "list row");
			await noHashId(row(page, waiting), "waiting row");

			// The detail.
			await page.evaluate((k) => {
				location.hash = `#/tickets/FOX-${k}`;
			}, n);
			const d = detail(page);
			await d
				.locator("strong", { hasText: `FOX-${n} 編號顯示` })
				.first()
				.waitFor();
			const preLink = d.getByRole("link", {
				name: `FOX-${pre} (Draft)`,
				exact: true,
			});
			assert.equal(await preLink.getAttribute("href"), `#/tickets/FOX-${pre}`);
			const conv = d.getByRole("link", { name: `Became FOX-${into}` });
			assert.equal(await conv.getAttribute("href"), `#/tickets/FOX-${into}`);
			await d
				.getByText(`Prerequisite FOX-${gone} was cancelled`)
				.first()
				.waitFor();
			await noHashId(d, "detail");

			// The editor.
			await d.getByRole("button", { name: "Edit" }).click();
			await form(page)
				.getByRole("heading", { name: `Edit FOX-${n}` })
				.waitFor();
			await noHashId(form(page), "editor");

			// A ready ticket waiting for its prerequisite.
			await page.evaluate((k) => {
				location.hash = `#/tickets/FOX-${k}`;
			}, waiting);
			await detail(page)
				.getByText(`Waiting for FOX-${pre} to be done`)
				.first()
				.waitFor();
			await noHashId(detail(page), "waiting detail");
			tickets.setStatusByUser(waiting, "cancelled");

			// 找不到工單.
			await page.evaluate(() => {
				location.hash = "#/tickets/FOX-9998";
			});
			await tab(page)
				.locator("section.missing")
				.getByRole("heading", { name: "Ticket FOX-9998 not found" })
				.waitFor();
			// The browser logs the hub's 404 for FOX-9998; that one is expected.
			const errs = admin?.errors ?? [];
			errs.splice(0, errs.length, ...errs.filter((e) => !/ 404 /.test(e)));
		},
	);

	test("prerequisite errors and the 前提 event name tickets FOX-N: missing, itself, a loop, a change [FOX-62 AC2]", async () => {
		const a = make("循環 A");
		const b = make("循環 B");
		await api("POST", `/${b}/depends`, { dependsOn: [a] });
		const ev = tickets
			.events(b)
			.filter((e) => e.kind === "depends")
			.at(-1)?.text;
		assert.equal(ev, `Depends on: (none) → FOX-${a}`);
		await api("POST", `/${b}/depends`, { dependsOn: [] });
		assert.equal(
			tickets
				.events(b)
				.filter((e) => e.kind === "depends")
				.at(-1)?.text,
			`Depends on: FOX-${a} → (none)`,
		);
		await api("POST", `/${b}/depends`, { dependsOn: [a] });

		const missing = await apiFails("POST", `/${b}/depends`, {
			dependsOn: [999999],
		});
		assert.equal(missing.status, 400);
		assert.equal(missing.error, "Prerequisite FOX-999999 does not exist");
		const self = await apiFails("POST", `/${a}/depends`, { dependsOn: [a] });
		assert.equal(self.error, `A ticket cannot depend on itself (FOX-${a})`);
		const loop = await apiFails("POST", `/${a}/depends`, { dependsOn: [b] });
		assert.equal(
			loop.error,
			`Prerequisite FOX-${b} would make a loop: FOX-${a} → FOX-${b} → FOX-${a}`,
		);
		const create = await apiFails("POST", "", {
			title: "x",
			repo,
			story: "s",
			acceptance: ["a"],
			dependsOn: [999999],
		});
		assert.equal(create.error, "Prerequisite FOX-999999 does not exist");
	});

	test('draft create and edit take dependsOn as 42, "#42", "FOX-42" or "fox-42"; other forms are refused [FOX-62 AC4]', async () => {
		const pre = make("被依賴的");
		for (const form of [
			pre,
			String(pre),
			`#${pre}`,
			`FOX-${pre}`,
			`fox-${pre}`,
		]) {
			const made = (await api("POST", "", {
				title: `前提 ${form}`,
				repo,
				story: "s",
				acceptance: ["a"],
				dependsOn: [form],
			})) as { ticket: { dependsOn: number[] } };
			assert.deepEqual(made.ticket.dependsOn, [pre], `create ${form}`);
			const other = make("另一張");
			const edited = (await api("PUT", `/${other}`, {
				title: "另一張",
				repo,
				story: "s",
				acceptance: ["a"],
				dependsOn: [form],
			})) as { ticket: { dependsOn: number[] } };
			assert.deepEqual(edited.ticket.dependsOn, [pre], `edit ${form}`);
		}
		const other = make("拒絕用");
		for (const bad of [
			`FOX${pre}`,
			`N-${pre}`,
			`#FOX-${pre}`,
			`FOX-${pre}x`,
			"FOX-0",
			"#-3",
			`ticket ${pre}`,
			1.5,
		]) {
			const c = await apiFails("POST", "", {
				title: "bad",
				repo,
				story: "s",
				acceptance: ["a"],
				dependsOn: [bad],
			});
			assert.equal(c.status, 400, String(bad));
			assert.match(c.error, /is not a ticket id/, String(bad));
			const e = await apiFails("PUT", `/${other}`, {
				title: "拒絕用",
				repo,
				story: "s",
				acceptance: ["a"],
				dependsOn: [bad],
			});
			assert.equal(e.status, 400, String(bad));
		}
	});
});
