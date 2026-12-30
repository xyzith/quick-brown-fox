/**
 * FOX-53 end to end: the page renews the Access login in the background
 * when the owner uses it, and says 「登入已過期」 when it cannot.
 *
 * One hub with the web build, a NOVA runner with the fake claude (auto-start
 * off), and one paired page. There is no Cloudflare here: the test plays
 * Access by choosing the JWT the browser sends (`setToken`), and "renews" it
 * when the hidden iframe asks for /admin/renew (`onRenew`). A JWT's age is
 * set by its iat, so "more than 5 minutes" needs no waiting.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { decodeJwt } from "jose";
import type { Page, Request, WebSocket } from "playwright";
import { loadConfig } from "../../hub/src/config.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, OWNER, TEAM } from "./fixtures/access.ts";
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
import { homeIn, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const MIN = 60;

/** The owner's JWT, issued `ageS` ago, good for `ttlS` (a day unless said). */
const ownerJwt = (ageS = 0, ttlS = 24 * 3600) =>
	jwt({ email: OWNER }, "aud-admin", { ageS, ttlS });

let tmp: string;
let http: string;
let server: TestHub["server"] | undefined;
let made: TestHub["made"] | undefined;
/** The pages' /admin/ws sockets, to cut them as a dropped connection would. */
const pageSockets = new Set<Duplex>();
let runner: Runner | undefined;
let admin: AdminPage | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let paths: RunnerPaths;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-access-"));
	const config = loadConfig({
		OWNER_EMAILS: OWNER,
		ACCESS_TEAM_DOMAIN: TEAM,
		ACCESS_AUD_HUB: "aud-hub",
		ACCESS_AUD_ADMIN: "aud-admin",
		ACCESS_AUD_RUNNER: "aud-runner",
	});
	const store = new RunnerStore(join(tmp, "hub.db"));
	web = await webDirs();
	const built = buildWeb(web);
	const hub = await startHub({
		config,
		web,
		runners: store,
		tickets: new TicketStore(join(tmp, "tickets.db"), undefined, []),
		repos: [],
		log: () => {},
	});
	server = hub.server;
	made = hub.made;
	server.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
		if (!req.url?.startsWith("/admin/ws")) return;
		pageSockets.add(socket);
		socket.on("close", () => pageSockets.delete(socket));
	});
	http = hub.http;

	paths = { configDir: join(tmp, "config"), stateDir: join(tmp, "state") };
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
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
		admin = await openAdmin(http, async () => ({
			"Cf-Access-Jwt-Assertion": await ownerJwt(),
		}));
		await pairInPage(admin.page, controlSocket(paths), "Playwright #53");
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

describe("GET /admin/api/session", () => {
	test("an owner request with a valid Access JWT gets 200 with that JWT's iat and exp in seconds [FOX-53 AC1]", async () => {
		const token = await ownerJwt(7 * MIN);
		const { iat, exp } = decodeJwt(token);
		const res = await fetch(`${http}/admin/api/session`, {
			headers: { "Cf-Access-Jwt-Assertion": token },
		});
		assert.equal(res.status, 200);
		const body = (await res.json()) as Record<string, unknown>;
		assert.equal(body.iat, iat);
		assert.equal(body.exp, exp);
		assert.ok(Number.isInteger(body.iat) && Number.isInteger(body.exp));
		// Still behind /admin's gate.
		const hubApp = await fetch(`${http}/admin/api/session`, {
			headers: {
				"Cf-Access-Jwt-Assertion": await jwt({ email: OWNER }, "aud-hub"),
			},
		});
		assert.equal(hubApp.status, 403);
		const none = await fetch(`${http}/admin/api/session`);
		assert.equal(none.status, 401);
	});
});

/** What the page did while a test watched it (from `reset` on). */
class Watch {
	/** Every request's pathname, in order. */
	#log: string[] = [];
	navigations: string[] = [];
	socketsClosed = 0;
	framesSent: string[] = [];
	constructor(readonly page: Page) {
		page.on("request", this.#onRequest);
		page.on("load", this.#onNav);
		page.on("websocket", this.#onSocket);
	}
	#onRequest = (r: Request) => this.#log.push(new URL(r.url()).pathname);
	/** Full page loads only: hash changes are the page's own routing. */
	#onNav = () => this.navigations.push(this.page.url());
	#onSocket = (ws: WebSocket) => {
		ws.on("close", () => this.socketsClosed++);
		ws.on("framesent", (f) => this.framesSent.push(String(f.payload)));
	};
	reset() {
		this.#log = [];
		this.navigations = [];
		this.socketsClosed = 0;
		this.framesSent = [];
	}
	stop() {
		this.page.off("request", this.#onRequest);
		this.page.off("load", this.#onNav);
		this.page.off("websocket", this.#onSocket);
	}
	get renews() {
		return this.#log.filter((p) => p === "/admin/renew");
	}
	get apiCalls() {
		return this.#log.filter(
			(p) => p.startsWith("/admin/api/") && p !== "/admin/api/session",
		);
	}
	/** Session reads after the first renewal request. */
	readsAfterRenew() {
		const i = this.#log.indexOf("/admin/renew");
		return i < 0
			? 0
			: this.#log.slice(i).filter((p) => p === "/admin/api/session").length;
	}
}

/** Watches freshPage started; btest stops them, also when a test fails. */
const watching: Watch[] = [];

/**
 * The paired page, reloaded with an Access JWT issued `ageS` ago (the page
 * reads its session on load). The watch counts from after the reload. A
 * fresh document has no user activation.
 */
async function freshPage(ageS: number, ttlS?: number) {
	assert.ok(admin, "the page paired in before()");
	const { page, context } = admin;
	await page.unroute("**/admin/renew*");
	await context.setExtraHTTPHeaders({
		"Cf-Access-Jwt-Assertion": await ownerJwt(ageS, ttlS),
	});
	const w = new Watch(page);
	watching.push(w);

	const loaded = page.waitForResponse(
		(r) => new URL(r.url()).pathname === "/admin/api/session",
	);
	await page.evaluate(() => {
		location.hash = "#/chat";
	});
	await page.reload();
	await page.locator("nav.tabs").waitFor({ state: "visible" });
	await loaded;
	await page.locator("fox-app header .status .good").first().waitFor();
	// A mark the page loses only on a full reload.
	await quietEval(page, "window.foxMark = 53");
	await sleep(300);
	// The reload itself counts as the owner's act for a few seconds (as a
	// reload by hand does); the tests start once it has worn off.
	await waitFor(
		async () => !(await quietEval(page, "navigator.userActivation.isActive")),
		"user activation worn off",
	);
	w.reset();
	return { page, context, w };
}

/** Plays Access at /admin/renew: before the request goes on, the browser's cookie becomes `next`. */
async function onRenew(next: () => Promise<string>) {
	assert.ok(admin);
	const { page, context } = admin;
	await page.route("**/admin/renew*", async (route) => {
		await context.setExtraHTTPHeaders({
			"Cf-Access-Jwt-Assertion": await next(),
		});
		await route.continue();
	});
}

const tab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("link", { name, exact: true });
/**
 * Runs `expression` in the page without a user gesture (page.evaluate
 * counts as one, and the page treats requests right after one as the
 * owner's).
 */
async function quietEval(page: Page, expression: string): Promise<unknown> {
	const cdp = await page.context().newCDPSession(page);
	try {
		const r = await cdp.send("Runtime.evaluate", {
			expression,
			returnByValue: true,
			userGesture: false,
		});
		return r.result.value;
	} finally {
		await cdp.detach();
	}
}
const stillSamePage = (page: Page) => quietEval(page, "window.foxMark");
const banner = (page: Page) => page.locator("fox-login-expired");

/** A browser test: without Chromium it fails with the install command. */
const btest = (name: string, fn: () => Promise<void>) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin, "the page paired in before()");
		const before = admin.errors.length;
		try {
			await fn();
		} finally {
			for (const w of watching.splice(0)) w.stop();
		}
		await sleep(100);
		assert.deepEqual(
			admin.errors
				.slice(before)
				// The 401s (and refused socket upgrades) the expired-login tests cause on purpose.
				.filter((e) => !/status of 401|HTTP Authentication failed/.test(e)),
			[],
		);
	});

describe("background Access renewal in headless Chromium", () => {
	btest(
		"JWT older than 5 minutes: an /admin/api call by the owner renews once in a hidden iframe, then re-reads the session; no reload, the WebSocket stays [FOX-53 AC2]",
		async () => {
			const { page, w } = await freshPage(6 * MIN);
			await onRenew(() => ownerJwt());
			await tab(page, "Runners").click();
			await waitFor(() => w.apiCalls.includes("/admin/api/runners"), "api");
			await waitFor(() => w.renews.length === 1, "one renewal");
			await waitFor(() => w.readsAfterRenew() >= 1, "session re-read");
			// The iframe is gone again, and a second action renews nothing more.
			await waitFor(
				async () => (await page.locator("iframe").count()) === 0,
				"iframe removed",
			);
			await tab(page, "Tickets").click();
			await sleep(500);
			assert.equal(w.renews.length, 1);
			assert.equal(await stillSamePage(page), 53);
			assert.deepEqual(w.navigations, []);
			assert.equal(w.socketsClosed, 0);
			assert.equal(await banner(page).count(), 0);
		},
	);

	btest(
		"JWT older than 5 minutes: a command the owner sends over /admin/ws renews too [FOX-53 AC2]",
		async () => {
			const { page, w } = await freshPage(10 * MIN);
			await onRenew(() => ownerJwt());
			// "Close all…" only sends the read-only session.inspect over the socket (it
			// lists what would close). Reloading the session list would not do: it
			// also calls /admin/api/planning, which renews by itself.
			const closeAll = page
				.locator("fox-chat nav.sessions")
				.getByRole("button", { name: "Close all…", exact: true });
			await closeAll.waitFor();
			assert.deepEqual(w.apiCalls, []);
			await closeAll.click();
			await waitFor(
				() => w.framesSent.some((f) => f.includes("session.inspect")),
				"session.inspect over the socket",
			);
			await waitFor(() => w.renews.length === 1, "one renewal");
			await waitFor(() => w.readsAfterRenew() >= 1, "session re-read");
			assert.equal(w.renews.length, 1);
			assert.deepEqual(w.apiCalls, []);
			assert.equal(await stillSamePage(page), 53);
			assert.deepEqual(w.navigations, []);
			assert.equal(w.socketsClosed, 0);
		},
	);

	btest(
		"JWT issued less than 5 minutes ago: the owner's actions start no renewal [FOX-53 AC3]",
		async () => {
			const { page, w } = await freshPage(4 * MIN);
			await onRenew(() => ownerJwt());
			await tab(page, "Runners").click();
			await waitFor(() => w.apiCalls.includes("/admin/api/runners"), "api");
			await tab(page, "Chat").click();
			await tab(page, "Tickets").click();
			await waitFor(() => w.apiCalls.includes("/admin/api/tickets"), "api");
			await sleep(1000);
			assert.deepEqual(w.renews, []);
			assert.equal(await page.locator("iframe").count(), 0);
		},
	);

	btest(
		"page open with an old JWT and no owner action: pings and automatic reloads start no renewal [FOX-53 AC4]",
		async () => {
			const { w } = await freshPage(30 * MIN);
			await onRenew(() => ownerJwt());
			// Automatic reloads: {t:"runners"} hints the hub pushes when the
			// runner order changes (here and back).
			// No Playwright locator calls from here on: they run in the page as a
			// user gesture, which would make the reloads look like the owner's.
			const before = w.apiCalls.length;
			await setOrder(["rho", "nova"]);
			await waitFor(
				() => w.apiCalls.length > before,
				"the page reloaded runners",
			);
			// The page's own keepalive ping (every 25s).
			await waitFor(
				() => w.framesSent.some((f) => f.includes('"t":"ping"')),
				"a keepalive ping",
				40_000,
			);
			await setOrder(["nova", "rho"]);
			await sleep(1500);
			assert.ok(w.apiCalls.length >= 2, "both reloads");
			assert.deepEqual(w.renews, []);
			assert.deepEqual(w.navigations, []);
			assert.equal(w.socketsClosed, 0);
		},
	);

	btest(
		"renewal fails (Access left the login expired): 「登入已過期」 banner with 「重新登入」, no 「連不上」, and no navigation until the button [FOX-53 AC5]",
		async () => {
			const { page, w } = await freshPage(6 * MIN);
			// Access answers the renewal with a login it no longer accepts.
			await onRenew(() => ownerJwt(25 * 3600, 24 * 3600));
			await tab(page, "Runners").click();
			await banner(page).waitFor();
			assert.match((await banner(page).textContent()) ?? "", /Login expired/);
			const relogin = banner(page).getByRole("button", {
				name: "Log in again",
			});
			await relogin.waitFor();
			assert.doesNotMatch(
				(await page.locator("fox-app header").textContent()) ?? "",
				/Cannot reach/,
			);
			await sleep(2000);
			assert.deepEqual(w.navigations, []);
			assert.equal(await stillSamePage(page), 53);
			// The button is the only way to the login: a full page load.
			await page.unroute("**/admin/renew*");
			await admin?.context.setExtraHTTPHeaders({
				"Cf-Access-Jwt-Assertion": await ownerJwt(),
			});
			const nav = page.waitForEvent("load");
			await relogin.click();
			await nav;
			await page.locator("nav.tabs").waitFor({ state: "visible" });
			assert.equal(await stillSamePage(page), undefined);
			assert.equal(await banner(page).count(), 0);
		},
	);

	btest(
		"login already expired: an action's 401 shows 「登入已過期」, not 「連不上」, and nothing navigates [FOX-53 AC5]",
		async () => {
			const { page, context, w } = await freshPage(MIN);
			// The login runs out while the page is open (the socket stays up).
			await context.setExtraHTTPHeaders({
				"Cf-Access-Jwt-Assertion": await ownerJwt(2 * MIN, MIN),
			});
			await tab(page, "Runners").click();
			await banner(page).waitFor();
			await banner(page)
				.getByRole("button", { name: "Log in again" })
				.waitFor();
			assert.doesNotMatch(
				(await page.locator("fox-app header").textContent()) ?? "",
				/Cannot reach/,
			);
			await sleep(1500);
			assert.deepEqual(w.navigations, []);
			assert.equal(await stillSamePage(page), 53);
			// The login works again (another tab logged in): the next answer
			// that is not a 401 (here a reload on a hub hint) takes the banner down.
			await context.setExtraHTTPHeaders({
				"Cf-Access-Jwt-Assertion": await ownerJwt(),
			});
			await setOrder(["nova", "rho"]);
			await banner(page).waitFor({ state: "detached" });
			await page.locator("fox-app header .status .good").first().waitFor();
		},
	);

	btest(
		"JWT past its exp: the owner's /admin/api call waits for the renewal and goes through, no 401, no banner [FOX-53 AC2]",
		async () => {
			// Expires while freshPage waits for the reload's user activation to wear off.
			const { page, w } = await freshPage(6 * MIN, 6 * MIN + 3);
			assert.ok(
				(await page.request.get("/admin/api/session")).status() === 401,
				"the cookie the page holds is dead now",
			);
			await onRenew(() => ownerJwt());
			const answered = page.waitForResponse(
				(r) => new URL(r.url()).pathname === "/admin/api/runners",
			);
			await tab(page, "Runners").click();
			assert.equal((await answered).status(), 200);
			assert.equal(w.renews.length, 1);
			await sleep(300);
			assert.equal(await banner(page).count(), 0);
			assert.deepEqual(w.navigations, []);
			assert.equal(w.socketsClosed, 0);
		},
	);

	btest(
		"a renewal tried while the JWT was still valid does not hold back the first one after its exp [FOX-53 AC2]",
		async () => {
			const born = 6 * MIN;
			const token = await ownerJwt(born, born + 12);
			const { page, context, w } = await freshPage(born, born + 12);
			await context.setExtraHTTPHeaders({ "Cf-Access-Jwt-Assertion": token });
			// Before exp Access keeps the cookie it has; after, it re-issues.
			let reissue = false;
			await onRenew(async () => (reissue ? ownerJwt() : token));
			await tab(page, "Runners").click();
			await waitFor(() => w.readsAfterRenew() >= 1, "first renewal read");
			assert.equal(w.renews.length, 1);
			const exp = decodeJwt(token).exp ?? 0;
			await sleep(exp * 1000 - Date.now() + 500);
			reissue = true;
			const answered = page.waitForResponse(
				(r) => new URL(r.url()).pathname === "/admin/api/tickets",
			);
			await tab(page, "Tickets").click();
			assert.equal((await answered).status(), 200);
			assert.equal(w.renews.length, 2);
			assert.equal(await banner(page).count(), 0);
		},
	);

	btest(
		"login expired and the socket drops: Access refuses the reconnects, the page shows 「登入已過期」 and never 「連不上」, nothing navigates; once the login works again the socket comes back and the banner goes [FOX-53 AC5]",
		async () => {
			const { page, context, w } = await freshPage(MIN);
			await context.setExtraHTTPHeaders({
				"Cf-Access-Jwt-Assertion": await ownerJwt(2 * MIN, MIN),
			});
			assert.ok(pageSockets.size > 0, "the page's socket is open");
			for (const s of pageSockets) s.destroy();
			const header = page.locator("fox-app header");
			const seen: string[] = [];
			const end = Date.now() + 20_000;
			while (!(await banner(page).count())) {
				seen.push((await header.textContent()) ?? "");
				if (Date.now() > end) throw new Error("no 登入已過期 banner");
				await sleep(100);
			}
			// A few more refused reconnects with the banner up.
			for (let i = 0; i < 30; i++) {
				seen.push((await header.textContent()) ?? "");
				await sleep(200);
			}
			assert.ok(
				!seen.some((t) => t.includes("Cannot reach")),
				seen.join(" | "),
			);
			assert.match((await header.textContent()) ?? "", /Login expired/);
			assert.deepEqual(w.navigations, []);
			assert.equal(await stillSamePage(page), 53);
			// Logged in again elsewhere: the next reconnect is let in.
			await context.setExtraHTTPHeaders({
				"Cf-Access-Jwt-Assertion": await ownerJwt(),
			});
			await banner(page).waitFor({ state: "detached", timeout: 20_000 });
			await page.locator("fox-app header .status .good").first().waitFor();
			assert.deepEqual(w.navigations, []);
		},
	);
});

/** The owner's runner order, set over the API (the hub pushes {t:"runners"}). */
async function setOrder(order: string[]) {
	const res = await fetch(`${http}/admin/api/runners/order`, {
		method: "PUT",
		headers: {
			"Cf-Access-Jwt-Assertion": await ownerJwt(),
			"X-Fox": "1",
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ order }),
	});
	assert.equal(res.status, 200);
}
