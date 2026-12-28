/**
 * FOX-165 end to end: the Runner tab's cards keep only the basics (name,
 * online, the claude login with Log in, auto-start state and, since
 * FOX-262, its switch and Prepare to shut down, Details); the rest moved
 * into a modal Details dialog; the cards reorder themselves by a grip
 * (mouse, touch) or ↑/↓ while focused, with no separate Order list.
 * One hub (hub.db file) for the whole file with a NOVA and a Rho runner
 * online (each with its own home, clone and claude config dir) and three
 * more approved runners that never connect (offline cards: enough to make
 * the page scroll at 390px). The page is paired with NOVA.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
	type RunnerId,
	type SigningKey,
} from "@fox/shared";
import type { BrowserContext, Locator, Page } from "playwright";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import {
	buildWeb,
	closeBrowser,
	dragGrip,
	launchBrowser,
	openAdmin,
	pairInPage,
	runnerDetails,
	watchErrors,
	webDirs,
} from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import { git, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const DAY = 86_400_000;
const REL = "work/fox";
const LIVE = ["nova", "rho"] as const;
/** Approved runners that never connect (offline cards). */
const SPARE = ["lab1", "lab2", "lab3"];
const ALL: RunnerId[] = [...LIVE, ...SPARE];

let tmp: string;
const repos: Repo[] = [{ name: "fox", path: REL }];
let deviceKey: SigningKey;
let web: Awaited<ReturnType<typeof webDirs>>;
let hub: TestHub;
let relay: Relay;
let runners: RunnerStore;
const paths = {} as Record<RunnerId, RunnerPaths>;
const homes = {} as Record<RunnerId, string>;
const claudeDirs = {} as Record<RunnerId, string>;
const live: Partial<Record<RunnerId, Runner>> = {};
let page: Page;
let touchCtx: BrowserContext | undefined;

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "runner.access" },
		"aud-runner",
	),
});

async function upRunner(role: RunnerId) {
	const r = new Runner({
		paths: paths[role],
		repos,
		home: homes[role],
		hubUrl: `${hub.http.replace(/^http:/, "ws:")}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m) => {
			if (process.env.FOX_E2E_LOG) console.error(`[${role}] ${m}`);
		},
		selfCheckIntervalMs: 150,
		claudeConfigDir: claudeDirs[role],
	} as ConstructorParameters<typeof Runner>[0]);
	await r.start();
	live[role] = r;
	await waitFor(
		() => relay.runnerState(role).autoStart !== undefined,
		`${role} online and reported`,
	);
}

async function downRunner(role: RunnerId) {
	await live[role]?.stop();
	delete live[role];
	await waitFor(() => !relay.runnerState(role).online, `${role} offline`);
}

const api = async (path: string, init: RequestInit = {}) => {
	const r = await fetch(`${hub.http}/admin/api/runners${path}`, {
		...init,
		headers: {
			...(await ownerHeaders()),
			"X-Fox": "1",
			"Content-Type": "application/json",
		},
	});
	if (r.status !== 200) assert.fail(`${r.status} ${await r.text()}`);
	return r.json() as Promise<{
		order: RunnerId[];
		paired: { id: RunnerId; code: string; approvedAt: string }[];
	}>;
};
const hubOrder = async () => (await api("")).order;
async function putOrder(order: RunnerId[]) {
	await api("/order", { method: "PUT", body: JSON.stringify({ order }) });
}

const openTab = (p: Page, name: string) =>
	p.locator("nav.tabs").getByRole("button", { name, exact: true }).click();
const pane = (p: Page) => p.locator("fox-app main > fox-runners");
const cardOf = (p: Page, role: RunnerId) =>
	pane(p).locator(`article.runner-card[data-runner="${role}"]`);
/** The cards' runners, top to bottom. */
const cardOrder = (p: Page) =>
	pane(p)
		.locator("article.runner-card")
		.evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.runner));
async function cardsTab(p: Page) {
	await openTab(p, "Runners");
	for (const r of ALL) await cardOf(p, r).waitFor({ timeout: 5000 });
}
const showsOrder = (p: Page, want: RunnerId[], what: string) =>
	waitFor(
		async () => (await cardOrder(p)).join() === want.join(),
		what,
		5000,
	).catch(async (e) => {
		throw new Error(
			`${(e as Error).message}; cards ${(await cardOrder(p)).join()}`,
		);
	});
const hubHasOrder = (want: RunnerId[], what: string) =>
	waitFor(async () => (await hubOrder()).join() === want.join(), what, 5000);
/** How many elements `l` matches are visible. */
const visibleCount = (l: Locator) =>
	l.evaluateAll((els) => els.filter((e) => e.checkVisibility()).length);
const textOf = async (l: Locator) =>
	((await l.textContent()) ?? "").replace(/\s+/g, " ").trim();
const dialogOf = (p: Page) => p.getByRole("dialog");

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-card-dialog-"));
	const up = join(tmp, "up");
	await mkdir(up, { recursive: true });
	git(up, "init", "-q", "-b", "main");
	git(up, "config", "user.email", "t@example.invalid");
	git(up, "config", "user.name", "t");
	await writeFile(join(up, "a.txt"), "a\n");
	git(up, "add", ".");
	git(up, "commit", "-qm", "init");
	deviceKey = await generateSigningKey();
	web = await webDirs();
	await buildWeb(web);
	runners = new RunnerStore(join(tmp, "hub.db"));
	for (const role of ALL) {
		const p = {
			configDir: join(tmp, `${role}-config`),
			stateDir: join(tmp, role),
		};
		paths[role] = p;
		await mkdir(p.configDir, { recursive: true, mode: 0o700 });
		await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
		const name =
			role === "nova" ? "NOVA" : role === "rho" ? "Rho" : `Lab ${role.at(-1)}`;
		runners.add((await loadOrCreateRunnerKey(p.configDir)).pub, name, role);
	}
	for (const role of LIVE) {
		homes[role] = join(tmp, `${role}-home`);
		claudeDirs[role] = join(tmp, `${role}-claude`);
		await mkdir(claudeDirs[role], { recursive: true, mode: 0o700 });
		await writeFile(
			join(paths[role].configDir, "devices.json"),
			JSON.stringify([
				{
					kid: deviceKey.kid,
					pub: deviceKey.pub,
					name: "phone",
					pairedAt: "x",
				},
			]),
			{ mode: 0o600 },
		);
		await writeFile(
			join(claudeDirs[role], ".credentials.json"),
			JSON.stringify({
				claudeAiOauth: {
					accessToken: "fake-access",
					refreshToken: "fake-refresh",
					expiresAt: Date.now() + 8 * 3_600_000,
					refreshTokenExpiresAt: Date.now() + 30 * DAY,
					subscriptionType: "max",
				},
			}),
			{ mode: 0o600 },
		);
		const clone = join(homes[role], REL);
		await mkdir(join(homes[role], "work"), { recursive: true });
		execFileSync("git", ["clone", "-q", "-o", "fox-sync", up, clone]);
	}
	runners.setLimits({ nova: 3, rho: 1 });
	const tickets = new TicketStore(join(tmp, "hub.db"), undefined, repos);
	hub = await startHub({ web, tickets, runners, repos, scheduleMs: 100 });
	relay = hub.relay;
	for (const role of LIVE) await upRunner(role);
	const a = await openAdmin(hub.http, ownerHeaders);
	page = a.page;
	await pairInPage(page, controlSocket(paths.nova), "Playwright", "nova");
	await page.locator("nav.tabs").waitFor({ state: "visible" });
});

after(async () => {
	await touchCtx?.close();
	for (const r of Object.values(live)) await r?.stop();
	hub?.made.close();
	hub?.server.close();
	await closeBrowser();
	if (!process.env.FOX_KEEP) await rm(tmp, { recursive: true, force: true });
	await rm(web.distDir, { recursive: true, force: true });
});

describe("Runner cards with a Details dialog and drag to reorder (FOX-165)", () => {
	test("at 1400px an approved online runner's card shows only its name, online, the claude login, auto-start, Log in again and Details [FOX-165 AC1]", async () => {
		await page.setViewportSize({ width: 1400, height: 900 });
		await page.reload();
		await page.locator("nav.tabs").waitFor({ state: "visible" });
		await cardsTab(page);
		const card = cardOf(page, "rho");
		assert.equal(
			await visibleCount(card.getByText("Rho", { exact: true })),
			1,
			"the name",
		);
		assert.equal(await textOf(card.locator(".runner-online")), "online");
		assert.match(
			await textOf(card.locator(".agent-login")),
			/^Logged in · max · until /,
		);
		assert.match(
			await textOf(card.locator(".autostart-state")),
			/Auto-start on/,
		);
		assert.equal(
			await visibleCount(card.getByRole("button", { name: "Log in again" })),
			1,
			"Log in again on the card",
		);
		assert.equal(
			await visibleCount(card.getByRole("button", { name: "Details" })),
			1,
			"Details on the card",
		);
		// Nothing else: the dialog's items are not visible on the card.
		for (const [what, l] of [
			["pairing code", card.locator(".runner-code")],
			["Pairing code text", card.getByText("Pairing code")],
			["Max concurrent tickets", card.locator("input[name=limit]")],
			["Max concurrent test jobs", card.locator("input[name=testLimit]")],
			["Delete archived sessions", card.locator("input[name=retention]")],
			// FOX-224: what the agents take is in the ability matrix.
			["checkboxes", card.locator("input[type=checkbox]")],
			["Repos", card.locator(".runner-repos")],
			["Rename", card.getByRole("button", { name: "Rename" })],
			[
				"Pair with this browser",
				card.getByRole("button", { name: "Pair with this browser" }),
			],
			["Revoke", card.getByRole("button", { name: "Revoke" })],
		] as const)
			assert.equal(await visibleCount(l), 0, `${what} not on the card`);
		const buttons = await card
			.locator("button:not(.grip)")
			.evaluateAll((els) =>
				els
					.filter((e) => e.checkVisibility())
					.map((e) => (e.textContent ?? "").trim()),
			);
		// FOX-177: plus the runner's Add agent; FOX-262: the auto-start switch
		// and Prepare to shut down.
		assert.deepEqual(buttons.sort(), [
			"Add agent",
			"Details",
			"Log in again",
			"Pause auto-start",
			"Prepare to shut down",
		]);
	});

	test("Details opens a modal dialog with the rest; Max concurrent tickets saved there shows after a reload; Esc closes it [FOX-165 AC2]", async () => {
		await page.setViewportSize({ width: 1400, height: 900 });
		await cardsTab(page);
		const rho = (await api("")).paired.find((p) => p.id === "rho");
		assert.ok(rho);
		const d = await runnerDetails(cardOf(page, "rho"));
		assert.equal(
			await d.evaluate((e) => e.matches("dialog:modal")),
			true,
			"a modal <dialog>",
		);
		assert.equal(await textOf(d.locator(".runner-code")), rho.code);
		assert.match(await textOf(d), /approved /);
		assert.match(await textOf(d), /Claude config .* Repo root /);
		for (const [what, l] of [
			["Rename", d.getByRole("button", { name: "Rename" })],
			["Max concurrent tickets", d.getByLabel("Max concurrent tickets")],
			["Max concurrent test jobs", d.getByLabel("Max concurrent test jobs")],
			[
				"Delete archived sessions after",
				d.getByLabel(/Delete archived sessions after/),
			],
			[
				"the agent's Delete",
				d.getByRole("button", { name: "Delete", exact: true }),
			],
			["Repos", d.locator(".runner-repos")],
			[
				"Pair with this browser",
				d.getByRole("button", { name: "Pair with this browser" }),
			],
			["Revoke", d.getByRole("button", { name: "Revoke" })],
		] as const)
			assert.ok((await visibleCount(l)) > 0, `${what} in the dialog`);
		assert.match(await textOf(d.locator(".runner-repos")), /fox/);
		await d.locator("input[name=limit]").fill("4");
		await d
			.locator("input[name=limit]")
			.locator("xpath=ancestor::form[1]")
			.getByRole("button", { name: "Save" })
			.click();
		await waitFor(() => runners.limits().rho === 4, "the Rho's limit stored");
		await page.reload();
		await page.locator("nav.tabs").waitFor({ state: "visible" });
		await cardsTab(page);
		const again = await runnerDetails(cardOf(page, "rho"));
		assert.equal(await again.locator("input[name=limit]").inputValue(), "4");
		// An error from the dialog shows in it, above the modal's backdrop.
		await again.locator("input[name=limit]").fill("99");
		await again
			.locator("input[name=limit]")
			.locator("xpath=ancestor::form[1]")
			.getByRole("button", { name: "Save" })
			.click();
		await again
			.locator("fox-toast")
			.waitFor({ state: "visible", timeout: 5000 });
		await page.keyboard.press("Escape");
		await dialogOf(page).waitFor({ state: "hidden", timeout: 5000 });
		runners.setLimits({ rho: 1 });
	});

	test("on a runner paired with this browser, Log in on the card shows the login flow on the card without opening Details [FOX-165 AC4]", async () => {
		await page.setViewportSize({ width: 1400, height: 900 });
		await cardsTab(page);
		const nova = cardOf(page, "nova");
		await nova.getByRole("button", { name: "Log in again" }).click();
		const flow = nova.locator("div.login-flow");
		await flow.waitFor({ timeout: 5000 });
		assert.equal(await visibleCount(dialogOf(page)), 0, "no dialog opened");
		assert.match(
			(await flow.locator("a.login-url").getAttribute("href")) ?? "",
			/^https:\/\/claude\.ai\/oauth\/authorize\?fake=\d+$/,
		);
		assert.equal(await visibleCount(flow.locator("input[name=code]")), 1);
		assert.equal(
			await visibleCount(flow.getByRole("button", { name: "Cancel" })),
			1,
		);
		// Leave no login running for the next tests.
		await flow.getByRole("button", { name: "Cancel" }).click();
		await waitFor(
			async () => (await flow.count()) === 0 || !(await flow.isVisible()),
			"the flow ended",
		);
	});

	test("with the dialog open and an unsaved Max concurrent tickets, the Rho going offline shows on the card and the dialog, and the box keeps its value [FOX-165 AC3]", async () => {
		await page.setViewportSize({ width: 1400, height: 900 });
		await cardsTab(page);
		const d = await runnerDetails(cardOf(page, "rho"));
		const box = d.locator("input[name=limit]");
		await box.fill("5");
		assert.equal(
			await visibleCount(
				d.getByRole("button", { name: "Pair with this browser" }),
			),
			1,
			"pairable while online",
		);
		try {
			await downRunner("rho");
			await waitFor(
				async () =>
					(await textOf(cardOf(page, "rho").locator(".runner-online"))) ===
					"offline",
				"the card says offline",
				5000,
			);
			await waitFor(
				async () =>
					(await visibleCount(
						d.getByRole("button", { name: "Pair with this browser" }),
					)) === 0,
				"the dialog follows: no pairing with an offline runner",
				5000,
			);
			assert.match(await textOf(d), /offline/, "the dialog says offline");
			assert.equal(await d.isVisible(), true, "the dialog stays open");
			assert.equal(await box.inputValue(), "5", "the typed value stays");
		} finally {
			await page.keyboard.press("Escape");
			if (!live.rho) await upRunner("rho");
		}
	});

	test("dragging the last card's grip with the mouse above the first card reorders the cards at once and in the hub, kept after a reload; no separate Order list [FOX-165 AC5]", async () => {
		await page.setViewportSize({ width: 1400, height: 900 });
		await putOrder(ALL);
		await page.reload();
		await page.locator("nav.tabs").waitFor({ state: "visible" });
		await cardsTab(page);
		await showsOrder(page, ALL, "the starting order");
		assert.equal(await page.locator("fox-runner-order").count(), 0);
		assert.equal(
			await page.getByRole("heading", { name: "Order", exact: true }).count(),
			0,
			"no Order heading",
		);
		const last = ALL.at(-1) as RunnerId;
		const grip = cardOf(page, last).locator(".grip");
		assert.ok(await grip.getAttribute("aria-label"), "the grip has a label");
		await dragGrip(page, cardOf(page, last), cardOf(page, ALL[0]));
		const want = [last, ...ALL.slice(0, -1)];
		await showsOrder(page, want, "the cards in the new order");
		await hubHasOrder(want, "the hub keeps the new order");
		await page.reload();
		await page.locator("nav.tabs").waitFor({ state: "visible" });
		await cardsTab(page);
		await showsOrder(page, want, "the new order after a reload");
	});

	test("↓ on the focused first card swaps it with the second, kept by the hub after a reload [FOX-165 AC6]", async () => {
		await page.setViewportSize({ width: 1400, height: 900 });
		await putOrder(ALL);
		await page.reload();
		await page.locator("nav.tabs").waitFor({ state: "visible" });
		await cardsTab(page);
		await showsOrder(page, ALL, "the starting order");
		const first = cardOf(page, ALL[0]);
		await first.focus();
		await first.press("ArrowDown");
		const want = [ALL[1], ALL[0], ...ALL.slice(2)];
		await showsOrder(page, want, "swapped on the page");
		await hubHasOrder(want, "the hub keeps the swap");
		assert.equal(
			await first.evaluate((e) => e === document.activeElement),
			true,
			"the moved card keeps the focus",
		);
		await page.reload();
		await page.locator("nav.tabs").waitFor({ state: "visible" });
		await cardsTab(page);
		await showsOrder(page, want, "the swap after a reload");
		// A card focused by a click keeps its arrows for scrolling.
		const top = cardOf(page, want[0]);
		await top.locator(".runner-claude").click({ position: { x: 3, y: 6 } });
		await page.keyboard.press("ArrowDown");
		await sleep(300);
		await showsOrder(page, want, "a clicked card does not move");
		assert.deepEqual(await hubOrder(), want, "the hub's order unchanged");
	});

	test("at 390px a touch drag on the grip reorders; a swipe up from elsewhere on a card scrolls the page and keeps the order [FOX-165 AC6]", async () => {
		await putOrder(ALL);
		const browser = await launchBrowser();
		touchCtx = await browser.newContext({
			baseURL: hub.http,
			extraHTTPHeaders: await ownerHeaders(),
			viewport: { width: 390, height: 844 },
			hasTouch: true,
			isMobile: true,
		});
		const p = await touchCtx.newPage();
		watchErrors(p);
		p.on("dialog", (d) => void d.accept());
		await p.goto("/admin");
		await pairInPage(p, controlSocket(paths.nova), "Phone", "nova");
		await p.locator("nav.tabs").waitFor({ state: "visible" });
		await cardsTab(p);
		await showsOrder(p, ALL, "the starting order");
		const cdp = await touchCtx.newCDPSession(p);
		// A touch drag: second card's grip onto the first card's top.
		const grip = cardOf(p, ALL[1]).locator(".grip");
		await grip.scrollIntoViewIfNeeded();
		const g = await grip.boundingBox({ timeout: 5000 });
		const f = await cardOf(p, ALL[0]).boundingBox();
		assert.ok(g && f);
		const swipe = async (
			from: { x: number; y: number },
			to: { x: number; y: number },
		) => {
			await cdp.send("Input.dispatchTouchEvent", {
				type: "touchStart",
				touchPoints: [from],
			});
			for (let i = 1; i <= 12; i++)
				await cdp.send("Input.dispatchTouchEvent", {
					type: "touchMove",
					touchPoints: [
						{
							x: from.x + ((to.x - from.x) * i) / 12,
							y: from.y + ((to.y - from.y) * i) / 12,
						},
					],
				});
			await cdp.send("Input.dispatchTouchEvent", {
				type: "touchEnd",
				touchPoints: [],
			});
		};
		const from = { x: g.x + g.width / 2, y: g.y + g.height / 2 };
		await swipe(from, { x: from.x, y: f.y + 4 });
		const want = [ALL[1], ALL[0], ...ALL.slice(2)];
		await showsOrder(p, want, "the touch drag reordered the cards");
		await hubHasOrder(want, "the hub keeps the touch order");
		// A swipe up from a card's name (not its grip) scrolls the page.
		const scrollTop = () =>
			p.evaluate(() => document.scrollingElement?.scrollTop ?? 0);
		await p.evaluate(() => document.scrollingElement?.scrollTo(0, 0));
		assert.ok(
			await p.evaluate(() => {
				const e = document.scrollingElement;
				return !!e && e.scrollHeight > e.clientHeight + 150;
			}),
			"the page is tall enough to scroll",
		);
		const name = cardOf(p, want[0]).getByText("Rho", { exact: true }).first();
		const n = await name.boundingBox();
		assert.ok(n);
		const start = { x: n.x + n.width / 2, y: n.y + n.height / 2 };
		await swipe(start, { x: start.x, y: start.y - 240 });
		await waitFor(
			async () => (await scrollTop()) > 50,
			"the swipe scrolled the page",
			5000,
		);
		await showsOrder(p, want, "the swipe kept the order");
		assert.deepEqual(await hubOrder(), want, "the hub's order unchanged");
	});
});
