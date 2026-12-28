/**
 * FOX-81 in the browser: the 工單 list's standby line and <fox-quota> change
 * by time on the shared RERUN_MS (30s) periodic re-run, with no timer set
 * for the computed moment (the next minute, the grace's end, a resetsAt),
 * and leave no timer behind when nothing changes by time.
 *
 * One hub (a hub clock the test moves: hubNow) with a NOVA and a Rho runner
 * (fake claude, no repos). Two ways to watch the page:
 * - Playwright's page.clock (wall time and performance.now() both fake;
 *   runFor moves both and fires due timers; the hub keeps the real clock,
 *   so it pushes nothing meanwhile): a change due at T shows only on the
 *   first 30-second tick after T, not at T.
 * - an init script that wraps setTimeout / setInterval and their clears and
 *   keeps the live ones with their delay and the stack that set them, so a
 *   test can ask which timers a module holds.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { OFFLINE_GRACE_MS, RERUN_MS, type RunnerId } from "@fox/shared";
import type { Page } from "playwright";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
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
import { runnerRows, ticketList } from "./fixtures/tickets-ui.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const MIN = 60_000;
assert.equal(RERUN_MS, 30_000, "the period the ticket names");

/** How far the hub's clock is ahead of the real one. */
let skew = 0;
const hubNow = () => Date.now() + skew;

let tmp: string;
let web: Awaited<ReturnType<typeof webDirs>>;
let hub: TestHub;
let relay: Relay;
const paths = {} as Record<RunnerId, RunnerPaths>;
const live: Partial<Record<RunnerId, Runner>> = {};
const pages: AdminPage[] = [];

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "runner.access" },
		"aud-runner",
	),
});

/**
 * Wraps the page's timer functions: `window.__fox81Timers(re)` lists the
 * live timers (kind, delay) whose setting stack matches `re`.
 */
const TIMER_RECORDER = `(() => {
	Error.stackTraceLimit = 50;
	const live = new Map();
	const oT = window.setTimeout, oI = window.setInterval;
	const cT = window.clearTimeout, cI = window.clearInterval;
	window.setTimeout = function (f, d, ...a) {
		const id = oT.call(window, function (...x) {
			live.delete(id);
			if (typeof f === "function") return f.apply(this, x);
		}, d, ...a);
		live.set(id, { kind: "timeout", delay: Number(d ?? 0), stack: new Error().stack ?? "" });
		return id;
	};
	window.setInterval = function (f, d, ...a) {
		const id = oI.call(window, f, d, ...a);
		live.set(id, { kind: "interval", delay: Number(d ?? 0), stack: new Error().stack ?? "" });
		return id;
	};
	window.clearTimeout = function (id) { live.delete(id); return cT.call(window, id); };
	window.clearInterval = function (id) { live.delete(id); return cI.call(window, id); };
	window.__fox81Timers = (re) =>
		[...live.values()]
			.filter((t) => new RegExp(re).test(t.stack))
			.map((t) => ({ kind: t.kind, delay: t.delay }));
})();`;

/** The live timers set from the module file `file` (e.g. "quota.js"). */
const timersOf = (page: Page, file: string) =>
	page.evaluate(
		(re) =>
			(
				window as unknown as {
					__fox81Timers: (re: string) => { kind: string; delay: number }[];
				}
			).__fox81Timers(re),
		`/${file.replace(".", "\\.")}:`,
	);

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-fox81-"));
	web = await webDirs();
	const built = buildWeb(web);
	const runners = new RunnerStore(join(tmp, "hub.db"));
	for (const role of ["nova", "rho"] as const) {
		const p = {
			configDir: join(tmp, `${role}-config`),
			stateDir: join(tmp, `${role}-state`),
		};
		paths[role] = p;
		await mkdir(p.configDir, { recursive: true, mode: 0o700 });
		await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
		// No windows, and observed now: no quota probe during the tests.
		await writeFile(
			join(p.stateDir, "quota.json"),
			JSON.stringify({ windows: {}, resumes: [], observedAt: Date.now() }),
			{ mode: 0o600 },
		);
		runners.add(
			(await loadOrCreateRunnerKey(p.configDir)).pub,
			role === "rho" ? "Rho" : "NOVA",
			role,
		);
	}
	hub = await startHub({
		web,
		runners,
		tickets: new TicketStore(join(tmp, "hub.db"), undefined, []),
		repos: [],
		now: hubNow,
		log: () => {},
	});
	relay = hub.relay;
	await built;
});

after(async () => {
	for (const a of pages) await a.context.close().catch(() => {});
	await closeBrowser();
	for (const r of Object.values(live)) await r?.stop();
	hub?.made.close();
	hub?.server.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

/** Starts that runner (if not running) and waits until it reported. */
async function runnerUp(role: RunnerId) {
	if (live[role]) return;
	const r = new Runner({
		paths: paths[role],
		hubUrl: `${hub.base}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		selfCheckIntervalMs: 3600_000,
		quotaProbeIdleMs: 3600_000,
	});
	await r.start();
	live[role] = r;
	await waitFor(
		() => relay.runnerState(role).autoStart === true,
		`${role} online and reported`,
	);
}

/** Stops that runner and waits until the hub saw it go. */
async function runnerDown(role: RunnerId) {
	await live[role]?.stop();
	delete live[role];
	await waitFor(() => !relay.runnerState(role).online, `${role} offline`);
}

/** The frames the hub sent the page over /admin/ws, as parsed JSON. */
type Frames = { t?: string }[];

/**
 * A fresh page paired with NOVA (both runners up), recording what the hub
 * pushes; with `clock`, its clock under the test's control from the first
 * script on; with `timers`, the timer recorder installed.
 */
async function freshPage(o: { clock?: boolean; timers?: boolean }) {
	await runnerUp("nova");
	await runnerUp("rho");
	await launchBrowser();
	const a = await openAdmin(hub.http, ownerHeaders);
	pages.push(a);
	if (o.timers) await a.context.addInitScript(TIMER_RECORDER);
	await pairInPage(a.page, controlSocket(paths.nova), "Playwright FOX-81");
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	const frames: Frames = [];
	a.page.on("websocket", (ws) =>
		ws.on("framereceived", (f) => {
			try {
				frames.push(JSON.parse(String(f.payload)));
			} catch {
				// not JSON
			}
		}),
	);
	if (o.clock) {
		await a.page.clock.install();
		clocked.add(a.page);
	}
	await ticketsPage(a);
	return { ...a, frames };
}

/** Pages whose clock the test controls (`freshPage({clock: true})`). */
const clocked = new WeakSet<Page>();

/**
 * A new load of the 工單 tab: the hub's runner frame as of now. A clocked
 * page loads with its clock flowing (the load may wait on timers) and is
 * paused once the line shows, so from then on only `runFor` moves it: a
 * slow machine's real seconds would otherwise reach the 30s tick early.
 */
async function ticketsPage(a: AdminPage & { refreshHeaders(): Promise<void> }) {
	const { page } = a;
	if (clocked.has(page)) await page.clock.resume();
	await a.refreshHeaders();
	await page.goto("/admin#/tickets");
	await page.reload();
	await page
		.locator("fox-ticket-list div.autostart[data-runner='rho']")
		.waitFor();
	if (clocked.has(page)) await pauseNow(page);
}

/** Pauses the page's flowing clock about where it is now. */
async function pauseNow(page: Page) {
	for (;;) {
		const t = await page.evaluate(() => Date.now());
		try {
			// A little ahead: the clock moves on while this call travels.
			return void (await page.clock.pauseAt(t + 200));
		} catch (e) {
			if (!/to the past/.test(String(e))) throw e;
		}
	}
}

const rhoLine = async (page: Page) =>
	(await runnerRows(page)).find((r) => r.rho)?.text ?? "";

async function rhoSays(page: Page, re: RegExp, what: string, ms = 10_000) {
	await waitFor(async () => re.test(await rhoLine(page)), what, ms).catch(
		async (e: Error) => {
			throw new Error(`${e.message}; the Rho line: ${await rhoLine(page)}`);
		},
	);
}

/** What the hub pushed that could make the list re-render on its own. */
const pushes = (frames: Frames) =>
	frames.filter((f) => f.t === "runner" || f.t === "runners");

/** NOVA goes offline and the hub's clock moves on by `offMs`. */
async function novaOfflineFor(offMs: number) {
	await runnerDown("nova");
	skew += offMs;
}

afterEach(async () => {
	await runnerUp("nova");
	await runnerUp("rho");
});

describe("the 工單 list's standby line re-renders every RERUN_MS (FOX-81)", () => {
	test("standby minutes move on the first periodic re-run after the minute, not at the minute; the grace's end likewise turns the line back to 在線 [FOX-81 AC1]", async () => {
		const a = await freshPage({ clock: true });
		const { page, frames } = a;

		// NOVA off 12m50s: its next minute is 10s away.
		await novaOfflineFor(12 * MIN + 50_000);
		await ticketsPage(a);
		await rhoSays(
			page,
			/^Rho: standby \(NOVA offline 12m, takes over at 30m\)/,
			"12 分",
		);
		let seen = frames.length;
		await page.clock.runFor(15_000);
		assert.match(
			await rhoLine(page),
			/offline 12m/,
			"15s on (past the minute, before the first 30s tick): not re-rendered at the minute",
		);
		await page.clock.runFor(16_000);
		await rhoSays(
			page,
			/^Rho: standby \(NOVA offline 13m/,
			"13 分 on the tick",
			3_000,
		);
		assert.deepEqual(pushes(frames.slice(seen)), [], "no push from the hub");

		// The grace ends 10s from the page load.
		await runnerUp("nova");
		await novaOfflineFor(OFFLINE_GRACE_MS - 10_000);
		await ticketsPage(a);
		await rhoSays(page, /^Rho: standby \(NOVA offline 29m/, "29 分");
		seen = frames.length;
		await page.clock.runFor(15_000);
		assert.match(
			await rhoLine(page),
			/^Rho: standby/,
			"15s on (past the grace's end, before the first tick): still 待命",
		);
		await page.clock.runFor(16_000);
		await rhoSays(
			page,
			/^Rho: online · auto-start on/,
			"back to 在線 on the tick",
			3_000,
		);
		assert.deepEqual(pushes(frames.slice(seen)), [], "no push from the hub");
		assert.deepEqual(a.errors, []);
	});

	test("nothing on standby: the list holds no timer; on standby its one timer is the RERUN_MS interval; standby over: none again [FOX-81 AC1] [FOX-81 AC2]", async () => {
		const a = await freshPage({ timers: true });
		const { page } = a;
		await rhoSays(page, /^Rho: online · auto-start on/, "no standby");
		assert.deepEqual(
			await timersOf(page, "ticket-list.js"),
			[],
			"no timer while nobody stands by",
		);
		await novaOfflineFor(5 * MIN);
		await ticketsPage(a);
		await rhoSays(page, /^Rho: standby \(NOVA offline 5m/, "standby");
		assert.deepEqual(
			await timersOf(page, "ticket-list.js"),
			[{ kind: "interval", delay: RERUN_MS }],
			"the standby re-renders on the periodic interval, no timeout",
		);
		await runnerUp("nova");
		await rhoSays(page, /^Rho: online · auto-start on/, "standby over");
		assert.deepEqual(
			await timersOf(page, "ticket-list.js"),
			[],
			"no timer once nobody stands by",
		);
		assert.deepEqual(a.errors, []);
	});

	test("after leaving the 工單 tab and coming back while still on standby, the minutes go on updating every RERUN_MS [FOX-81 AC2]", async () => {
		const a = await freshPage({ clock: true });
		const { page } = a;
		const tab = (name: string) =>
			page
				.locator("nav.tabs")
				.getByRole("button", { name, exact: true })
				.click();

		// NOVA off 12m20s; away for 30s; back at 12m50s: the minute 10s away.
		await novaOfflineFor(12 * MIN + 20_000);
		await ticketsPage(a);
		await rhoSays(page, /^Rho: standby \(NOVA offline 12m/, "12 分");
		await tab("Chat");
		await waitFor(
			async () =>
				(await ticketList(page).count()) === 0 ||
				!(await ticketList(page).evaluate((e) => e.isConnected)),
			"the list left the page",
		);
		await page.clock.runFor(30_000);
		await tab("Tickets");
		await rhoSays(page, /^Rho: standby \(NOVA offline 12m/, "back: 12 分");
		await page.clock.runFor(15_000);
		assert.match(
			await rhoLine(page),
			/offline 12m/,
			"15s after coming back (past the minute, before the first tick): not re-rendered at the minute",
		);
		await page.clock.runFor(16_000);
		await rhoSays(
			page,
			/^Rho: standby \(NOVA offline 13m/,
			"13 分 on the tick",
			3_000,
		);
		await page.clock.runFor(RERUN_MS);
		await page.clock.runFor(RERUN_MS);
		await rhoSays(
			page,
			/^Rho: standby \(NOVA offline 14m/,
			"14 分 two ticks on",
			3_000,
		);
		assert.deepEqual(a.errors, []);
	});
});

/** A fresh, unpaired admin page (the module defines <fox-quota>). */
async function quotaPage(o: { clock?: boolean; timers?: boolean }) {
	await launchBrowser();
	const a = await openAdmin(hub.http, ownerHeaders);
	pages.push(a);
	if (o.timers) await a.context.addInitScript(TIMER_RECORDER);
	if (o.clock) await a.page.clock.install();
	if (o.timers || o.clock) await a.page.reload();
	await a.page.evaluate(() => customElements.whenDefined("fox-quota"));
	return a;
}

type Win = { utilization: number; inMs: number };

/** Adds a <fox-quota id=q81> to the body; `wins` (resetsAt = page now + inMs) or none. */
const addQuota = (page: Page, wins?: Record<string, Win>) =>
	page.evaluate((wins) => {
		const q = document.createElement("fox-quota") as HTMLElement & {
			windows?: unknown;
		};
		q.id = "q81";
		document.body.append(q);
		if (wins)
			q.windows = Object.fromEntries(
				Object.entries(wins).map(([k, w]) => [
					k,
					{ utilization: w.utilization, resetsAt: Date.now() + w.inMs },
				]),
			);
	}, wins);

const setWindows = (page: Page, wins: Record<string, Win> | undefined) =>
	page.evaluate((wins) => {
		const q = document.getElementById("q81") as HTMLElement & {
			windows?: unknown;
		};
		q.windows = wins
			? Object.fromEntries(
					Object.entries(wins).map(([k, w]) => [
						k,
						{ utilization: w.utilization, resetsAt: Date.now() + w.inMs },
					]),
				)
			: undefined;
	}, wins);

const quotaText = (page: Page) =>
	page.locator("#q81").evaluate((e) => e.textContent ?? "");

describe("<fox-quota> re-renders every RERUN_MS (FOX-81)", () => {
	test("the time left moves on each 30s tick; a window past its resetsAt shows 0% and no time on the first tick after it, not at resetsAt [FOX-81 AC3]", async () => {
		const { page, errors } = await quotaPage({ clock: true });
		await addQuota(page, {
			five_hour: { utilization: 0.5, inMs: 10_000 },
			seven_day: { utilization: 0.25, inMs: 60 * MIN + 40_000 },
		});
		assert.equal(await quotaText(page), "5h 50% (1m) · 7d 25% (1h1m)");
		await page.clock.runFor(15_000);
		assert.equal(
			await quotaText(page),
			"5h 50% (1m) · 7d 25% (1h1m)",
			"15s on (past the reset, before the first 30s tick): not re-rendered at resetsAt",
		);
		await page.clock.runFor(16_000);
		await waitFor(
			async () => (await quotaText(page)) === "5h 0% · 7d 25% (1h0m)",
			"0% with no time, and the time left moved, on the tick",
			3_000,
		).catch(async (e: Error) => {
			throw new Error(`${e.message}; shows: ${await quotaText(page)}`);
		});
		await page.clock.runFor(2 * RERUN_MS);
		await waitFor(
			async () => (await quotaText(page)) === "5h 0% · 7d 25% (59m)",
			"two ticks on",
			3_000,
		).catch(async (e: Error) => {
			throw new Error(`${e.message}; shows: ${await quotaText(page)}`);
		});
		assert.deepEqual(errors, []);
	});

	test("while it shows a window, <fox-quota>'s one timer is the RERUN_MS interval (no timeout for resetsAt) [FOX-81 AC3]", async () => {
		const { page, errors } = await quotaPage({ timers: true });
		await addQuota(page, {
			five_hour: { utilization: 0.5, inMs: 10_000 },
			seven_day: { utilization: 0.25, inMs: 3 * 24 * 60 * MIN },
		});
		await waitFor(
			async () => (await quotaText(page)).startsWith("5h 50%"),
			"shown",
		);
		assert.deepEqual(await timersOf(page, "quota.js"), [
			{ kind: "interval", delay: RERUN_MS },
		]);
		await sleep(50);
		assert.deepEqual(errors, []);
	});

	test("<fox-quota> with no windows, or taken off the page, holds no timer [FOX-81 AC4]", async () => {
		const { page, errors } = await quotaPage({ timers: true });
		await addQuota(page);
		assert.deepEqual(
			await timersOf(page, "quota.js"),
			[],
			"never given windows",
		);
		await setWindows(page, {});
		assert.deepEqual(await timersOf(page, "quota.js"), [], "no windows");
		await setWindows(page, { five_hour: { utilization: 0.5, inMs: 60 * MIN } });
		assert.notEqual(await quotaText(page), "", "a window shows");
		await setWindows(page, undefined);
		assert.equal(await quotaText(page), "", "NOVA offline: nothing shown");
		assert.deepEqual(
			await timersOf(page, "quota.js"),
			[],
			"windows gone (NOVA offline)",
		);
		await setWindows(page, { five_hour: { utilization: 0.5, inMs: 60 * MIN } });
		await page.locator("#q81").evaluate((e) => e.remove());
		assert.deepEqual(
			await timersOf(page, "quota.js"),
			[],
			"removed from the page",
		);
		assert.deepEqual(errors, []);
	});
});
