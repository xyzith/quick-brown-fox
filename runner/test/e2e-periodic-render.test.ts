/**
 * FOX-77 in the browser: the 工單 tab re-renders what changes by time alone
 * (a quota pause in the detail, a held place in the list) every 30 seconds
 * while such a thing is on screen, with no timer set for the moment itself
 * and no push from the hub.
 *
 * One hub, a NOVA runner with the fake claude (auto-start off, its 5-hour
 * window over the threshold until two hours from now, from quota.json),
 * and per test a fresh page paired with it whose clock Playwright controls
 * (page.clock). The hub keeps the real clock, so nothing it knows changes:
 * the test jumps the page's clock past the moment without firing timers
 * (setSystemTime), then runs it 30 seconds on; only a periodic re-render
 * can bring the page up to date.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	HOLD_MS,
	hhmm,
	type Repo,
	resetText,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import type { Page } from "playwright";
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
	webDirs,
} from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import {
	openTicket,
	reloadTickets,
	ticketDetail,
	ticketRow,
} from "./fixtures/tickets-ui.ts";
import {
	gitRepo,
	sleep,
	tamperTicket,
	waitFor,
	withSync,
} from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
/** The re-render period the ticket asks for. */
const PERIOD = 30_000;

let tmp: string;
let repo: string;
let http: string;
let dbPath: string;
let tickets: TicketStore;
let relay: Relay;
let server: TestHub["server"] | undefined;
let made: TestHub["made"] | undefined;
let runner: Runner | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let paths: RunnerPaths;
/** When NOVA's 5-hour window resets (its gate is shut until then). */
let resetsAt: number;
const pages: AdminPage[] = [];

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-periodic-"));
	repo = withSync(gitRepo(join(tmp, "repo")));
	const repos: Repo[] = [{ name: repo, path: repo }];
	const config = loadConfig({
		OWNER_EMAILS: OWNER,
		ACCESS_TEAM_DOMAIN: TEAM,
		ACCESS_AUD_HUB: "aud-hub",
		ACCESS_AUD_ADMIN: "aud-admin",
		ACCESS_AUD_RUNNER: "aud-runner",
	});
	const store = new RunnerStore(join(tmp, "hub.db"));
	dbPath = join(tmp, "tickets.db");
	tickets = new TicketStore(dbPath, undefined, repos);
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
	// Auto-start off: a ready ticket here never starts.
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	// NOVA's 5-hour window over its threshold for two more hours, as a
	// rate_limit_event left it (observed now: no quota probe meanwhile).
	resetsAt = Date.now() + 2 * 3600_000;
	await writeFile(
		join(paths.stateDir, "quota.json"),
		JSON.stringify({
			windows: {
				five_hour: { utilization: 0.95, resetsAt, status: "allowed" },
			},
			resumes: [],
			observedAt: Date.now(),
		}),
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
		selfCheckIntervalMs: 600_000,
	});
	await runner.start();
	await built;
	await waitFor(
		() => relay.runnerState("nova").quota?.ok === false,
		"NOVA online with its gate shut",
	);
});

after(async () => {
	for (const a of pages) await a.context.close();
	await closeBrowser();
	await runner?.stop();
	made?.close();
	server?.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

/** A ready ticket (a grant signed by some device: the hub cannot check whose). */
async function readyTicket(title: string) {
	const id = tickets.create(
		{
			title,
			repo,
			story: `身為擁有者，我想要${title}。`,
			acceptance: ["照做"],
		},
		"user",
	).id;
	const t = tickets.get(id) as Ticket;
	tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await signAuthorization(await generateSigningKey(), t),
	);
	relay.ticketChanged(id);
	return id;
}

/** The frames the hub sent the page over /admin/ws, as parsed JSON. */
type Frames = { t?: string }[];

/**
 * A fresh page paired with NOVA, its clock under the test's control from
 * the first script on (installed, then reloaded), recording what the hub
 * pushes to it.
 */
async function clockPage(): Promise<{ page: Page; frames: Frames }> {
	await launchBrowser();
	const a = await openAdmin(http, ownerHeaders);
	pages.push(a);
	await pairInPage(a.page, controlSocket(paths), "Playwright FOX-77");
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
	await a.page.clock.install();
	await a.page.reload();
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	return { page: a.page, frames };
}

/** What the hub pushed that could make the page re-render on its own. */
const pushes = (frames: Frames) =>
	frames.filter(
		(f) => f.t === "tickets" || f.t === "runner" || f.t === "runners",
	);

describe("the 工單 tab re-renders time-bound content every 30s by itself (FOX-77)", () => {
	test("a ready ticket held up by NOVA's quota pause: once the browser clock passes the reset, the detail re-renders within 30s with no hub push and the pause note is gone [FOX-77 AC7]", async () => {
		const id = await readyTicket("等額度");
		const { page, frames } = await clockPage();
		await openTicket(page, id);
		const note = ticketDetail(page).locator(".start-block");
		await note
			.filter({ hasText: `Quota paused, resets at ${resetText(resetsAt)}` })
			.waitFor();
		const seen = frames.length;
		// Past the reset, no timer fired; then 30 seconds of page time.
		await page.clock.setSystemTime(resetsAt + 1_000);
		await page.clock.runFor(PERIOD);
		await waitFor(
			// NOVA's auto-start is off here, which stays said (FOX-178).
			async () => !/quota/i.test((await note.textContent()) ?? ""),
			"the detail drops 額度暫停 by itself",
			3_000,
		);
		assert.deepEqual(pushes(frames.slice(seen)), [], "no push from the hub");
	});

	test("a blocked ticket's 「保留名額」 in the list: once the browser clock passes the hold's end, the list re-renders within 30s with no hub push and 「保留名額」 is gone [FOX-77 AC8]", async () => {
		const id = await readyTicket("保留中");
		const at = new Date().toISOString();
		tamperTicket(dbPath, id, (t) => {
			t.status = "blocked";
			t.ranOn = "nova";
			t.sessions = ["s-fox77"];
			t.blocker = { at, by: "s-fox77", where: "AC1", tried: "", need: "決定" };
		});
		const holdEnd = Date.parse(at) + HOLD_MS;
		const { page, frames } = await clockPage();
		await reloadTickets(page);
		const row = ticketRow(page, id);
		await row
			.filter({ hasText: `Place held until ${hhmm(holdEnd)}` })
			.waitFor();
		const seen = frames.length;
		await page.clock.setSystemTime(holdEnd + 1_000);
		await page.clock.runFor(PERIOD);
		await waitFor(
			async () => !((await row.textContent()) ?? "").includes("Place held"),
			"the row drops 保留名額 by itself",
			3_000,
		);
		assert.deepEqual(pushes(frames.slice(seen)), [], "no push from the hub");
		await sleep(50);
	});
});
