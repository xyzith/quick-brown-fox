/**
 * FOX-87 in the browser: the time lengths and times on screen come from the
 * shared helpers (shared/src/time-text.ts), so they read alike everywhere:
 * lengths as 45s / 5m3s / 2h10m / 1d2h (no 「分」「秒」), times as
 * 「12/4 13:27」 this year and HH:MM where only a time of day is wanted.
 *
 * One hub (a hub clock the test moves: hubNow) with a NOVA runner (fake
 * claude, auto-start off, a 5-hour window at 50% resetting in 2h10m from
 * quota.json) and a Rho runner (auto-start on, no windows), a pending third
 * runner (the Runner tab's 待核准 row), a DeviceClient to start chat
 * sessions, and one page paired with NOVA. The standby test runs last: it
 * takes NOVA offline.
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
	type RunnerId,
	type SessionHistory,
	type SigningKey,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import type { Page } from "playwright";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import type { DeviceClient } from "../src/devtools/device.ts";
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
import { connectDevice, startHub, type TestHub } from "./fixtures/hub.ts";
import {
	openTicket,
	reloadTickets,
	runnerRows,
	ticketDetail,
	ticketRow,
} from "./fixtures/tickets-ui.ts";
import { gitRepo, sleep, tamperTicket, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const MIN = 60_000;

/** How far the hub's clock is ahead of the real one. */
let skew = 0;
const hubNow = () => Date.now() + skew;

let tmp: string;
let repo: string;
let dbPath: string;
let tickets: TicketStore;
let hub: TestHub | undefined;
let relay: Relay;
let device: DeviceClient | undefined;
let admin: (AdminPage & { refreshHeaders(): Promise<void> }) | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
const paths = {} as Record<RunnerId | "pending", RunnerPaths>;
const live: Partial<Record<RunnerId | "pending", Runner>> = {};

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "runner.access" },
		"aud-runner",
	),
});

function makeRunner(id: RunnerId | "pending") {
	return new Runner({
		paths: paths[id],
		hubUrl: `${(hub as TestHub).base}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		slashProbeTimeoutMs: 1500,
		selfCheckIntervalMs: 3600_000,
		quotaProbeIdleMs: 3600_000,
	});
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-fox87-"));
	repo = await gitRepo(join(tmp, "repo"));
	const repos: Repo[] = [{ name: repo, path: repo }];
	web = await webDirs();
	const built = buildWeb(web);
	const runners = new RunnerStore(join(tmp, "hub.db"));
	const deviceKey: SigningKey = await generateSigningKey();
	const now = Date.now();
	for (const id of ["nova", "rho", "pending"] as const) {
		const p = {
			configDir: join(tmp, `${id}-config`),
			stateDir: join(tmp, `${id}-state`),
		};
		paths[id] = p;
		await mkdir(p.configDir, { recursive: true, mode: 0o700 });
		await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
		// NOVA's 5-hour window: under the threshold, resetting in 2h10m
		// (plus a margin for the set-up); observed now, so no quota probe.
		const windows =
			id === "nova"
				? {
						five_hour: {
							utilization: 0.5,
							resetsAt: now + 2 * 3600_000 + 10 * MIN + 25_000,
							status: "allowed",
						},
					}
				: {};
		await writeFile(
			join(p.stateDir, "quota.json"),
			JSON.stringify({ windows, resumes: [], observedAt: now }),
			{ mode: 0o600 },
		);
		if (id === "nova") {
			// Auto-start off: the tickets here never start.
			await writeFile(
				join(p.stateDir, "settings.json"),
				JSON.stringify({ autoStart: false }),
				{ mode: 0o600 },
			);
			await writeFile(
				join(p.configDir, "devices.json"),
				JSON.stringify([
					{
						kid: deviceKey.kid,
						pub: deviceKey.pub,
						name: "cli",
						pairedAt: "x",
					},
				]),
				{ mode: 0o600 },
			);
		}
		// The third runner stays unapproved: a 待核准 row.
		if (id !== "pending")
			runners.add(
				(await loadOrCreateRunnerKey(p.configDir)).pub,
				id === "rho" ? "Rho" : "NOVA",
				id,
			);
	}
	dbPath = join(tmp, "tickets.db");
	tickets = new TicketStore(dbPath, undefined, repos);
	hub = await startHub({
		web,
		runners,
		tickets,
		repos,
		now: hubNow,
		log: () => {},
	});
	relay = hub.relay;
	for (const id of ["nova", "rho"] as const) {
		const r = makeRunner(id);
		await r.start();
		live[id] = r;
		await waitFor(
			() => relay.runnerState(id).autoStart !== undefined,
			`${id} online and reported`,
		);
	}
	const pending = makeRunner("pending");
	await pending.start();
	live.pending = pending;
	device = await connectDevice(
		hub.base,
		deviceKey,
		(await loadOrCreateRunnerKey(paths.nova.configDir)).pub,
	);
	await built;
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(hub.http, ownerHeaders);
		await pairInPage(
			admin.page,
			controlSocket(paths.nova),
			"Playwright FOX-87",
		);
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
	} catch {
		// Each test fails on its own (launchBrowser says why).
	}
});

after(async () => {
	await admin?.context.close().catch(() => {});
	await closeBrowser();
	device?.close();
	for (const r of Object.values(live)) await r?.stop();
	hub?.made.close();
	hub?.server.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

/** A browser test: without Chromium it fails with the install command. */
const btest = (name: string, fn: (page: Page) => Promise<void>) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin, "the page paired in before()");
		await admin.refreshHeaders();
		await fn(admin.page);
		await sleep(100);
		assert.deepEqual(admin.errors, []);
	});

const tab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true }).click();

/** A text with a time length in it, waited for until it matches `re`. */
async function textOf(
	what: string,
	get: () => Promise<string>,
	re: RegExp,
	ms = 10_000,
) {
	let last = "";
	return waitFor(
		async () => {
			last = await get();
			return re.test(last) ? last : undefined;
		},
		what,
		ms,
	).catch((e: Error) => {
		throw new Error(`${e.message}; shown: ${JSON.stringify(last)}`);
	});
}

/** Text with no 「分」「秒」 (FOX-87: lengths are compact English). */
const noChinese = (text: string, what: string) =>
	assert.doesNotMatch(text, /[分秒]/, `${what}: ${JSON.stringify(text)}`);

// ---- chat ----

const dev = () => device as DeviceClient;
const history = async (sessionId: string) =>
	(
		await dev().request<SessionHistory, "session.history">("session.history", {
			sessionId,
			fromSeq: 0,
		})
	).events.map((e) => e.event as { type?: string });
const resultCount = async (id: string) =>
	(await history(id)).filter((e) => e.type === "result").length;

/** One fake-claude directive line writing `o` as a raw stdout line. */
const emit = (o: object) =>
	`EMIT ${Buffer.from(JSON.stringify(o)).toString("base64")}`;

async function createSession(prompt: string) {
	const { sessionId } = await dev().request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: repo, prompt });
	return sessionId;
}

const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const pane = (page: Page) => chat(page).locator("section.pane.chat");

async function openSession(page: Page, id: string) {
	await tab(page, "Chat");
	await chat(page).waitFor();
	await chat(page).locator(`button.session[data-session="${id}"]`).click();
	await chat(page)
		.locator(`button.session.active[data-session="${id}"]`)
		.waitFor();
}

describe("time lengths on screen use the shared compact format (FOX-87)", () => {
	btest(
		"chat status line: a tool in flight shows its time as 「3s」 (compact), not 「3 秒」 [FOX-87 AC3]",
		async (page) => {
			const id = await createSession("FOX-87 activity");
			await waitFor(async () => (await resultCount(id)) > 0, "first result");
			await openSession(page, id);
			const n = await resultCount(id);
			const r = await dev().command("session.send", {
				sessionId: id,
				text: "TOOLS 1 6000",
			});
			assert.equal(r.ok, true, r.error ?? "");
			const activity = pane(page).locator(".busy fox-activity");
			await textOf(
				"the status line shows 正在跑 Bash",
				async () =>
					(await activity.isVisible())
						? ((await activity.textContent()) ?? "")
						: "",
				/^Running Bash · /,
			);
			await sleep(2200);
			const text = await textOf(
				"the status line's time is compact (Ns / NmNs)",
				async () => (await activity.textContent()) ?? "",
				/^Running Bash · (\d+s|\d+m\d+s)$/,
				3_000,
			);
			noChinese(text, "the status line");
			await waitFor(async () => (await resultCount(id)) > n, "result", 15_000);
		},
	);

	btest(
		"chat: a turn's duration shows as 「2m5s」 and 「2h10m」 (compact, hours past an hour) [FOX-87 AC3]",
		async (page) => {
			const result = (ms: number) =>
				emit({
					type: "result",
					subtype: "success",
					num_turns: 1,
					total_cost_usd: 0.001,
					duration_ms: ms,
				});
			const id = await createSession(
				[
					"FOX-87 durations",
					result(125_000),
					result(2 * 3600_000 + 10 * MIN + 5_000),
				].join("\n"),
			);
			await waitFor(async () => (await resultCount(id)) >= 3, "3 results");
			await openSession(page, id);
			const results = pane(page).locator(".items .result");
			await waitFor(async () => (await results.count()) >= 3, "results shown");
			const texts = await results.allTextContents();
			assert.ok(
				texts.some((t) => /· 2m5s( ·|$)/.test(t)),
				`a 2m5s result in ${JSON.stringify(texts)}`,
			);
			assert.ok(
				texts.some((t) => /· 2h10m( ·|$)/.test(t)),
				`a 2h10m result in ${JSON.stringify(texts)}`,
			);
			for (const t of texts) noChinese(t, "a result line");
		},
	);

	btest(
		"header quota: the 5-hour window's time left reads 「(2h10m)」 [FOX-87 AC3]",
		async (page) => {
			const quota = page.locator("fox-quota").filter({ hasText: "5h" }).first();
			const text = await textOf(
				"the header quota",
				async () => (await quota.textContent()) ?? "",
				/5h \d+% \(\d+h\d+m\)/,
			);
			assert.match(text, /5h 50% \(2h10m\)/);
		},
	);
});

// ---- times ----

/** A blocked ticket on NOVA, holding its place until blocker.at + HOLD_MS. */
async function heldTicket(title: string) {
	const id = tickets.create(
		{
			title,
			repo,
			story: `身為擁有者，我想要${title}。`,
			acceptance: ["照做"],
		},
		"user",
	).id;
	tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await signAuthorization(
			await generateSigningKey(),
			tickets.get(id) as Ticket,
		),
	);
	const at = new Date().toISOString();
	tamperTicket(dbPath, id, (t) => {
		t.status = "blocked";
		t.ranOn = "nova";
		t.sessions = ["s-fox87"];
		t.blocker = { at, by: "s-fox87", where: "AC1", tried: "", need: "決定" };
	});
	return { id, holdEnd: Date.parse(at) + HOLD_MS };
}

/** 「12/4 13:27」: this year's date and time (FOX-87). */
const THIS_YEAR = /^\d{1,2}\/\d{1,2} \d{2}:\d{2}$/;
/** The 「12/4 13:27」 shape for a time `ms` in the browser's local time. */
const dateTime = (ms: number) => {
	const d = new Date(ms);
	return `${d.getMonth() + 1}/${d.getDate()} ${hhmm(ms)}`;
};

describe("times on screen use the shared time format (FOX-87)", () => {
	btest(
		"ticket detail: each event's time reads 「12/4 13:27」 [FOX-87 AC4]",
		async (page) => {
			const { id } = await heldTicket("事件時間");
			await openTicket(page, id);
			const subs = await ticketDetail(page)
				.locator("ul.log li > span.sub")
				.allTextContents();
			assert.ok(subs.length > 0, "the detail lists events");
			for (const s of subs) {
				const time = s.split(" · ")[0];
				assert.match(time, THIS_YEAR, `event time in ${JSON.stringify(s)}`);
			}
		},
	);

	btest(
		"Runner tab: 核准於 and 連上 read 「12/4 13:27」, not 「2026-12-04 13:27」 [FOX-87 AC4]",
		async (page) => {
			const approved = Date.now();
			await tab(page, "Runners");
			const runners = page.locator("fox-app main > fox-runners");
			const paired = runners.locator("article.runner-card");
			await waitFor(async () => (await paired.count()) >= 2, "paired rows");
			const pending = runners.locator("li.runner.pending");
			await pending.first().waitFor();
			const rows = [
				...(await paired.locator("span.sub").allTextContents()),
				...(await pending.locator("span.sub").allTextContents()),
			];
			const said = JSON.stringify(rows);
			assert.doesNotMatch(
				said,
				/\d{4}-\d{2}-\d{2}/,
				`no ISO-style date: ${said}`,
			);
			const times = [
				...said.matchAll(/(?:approved|connected) ([^·"]+?)(?= ·|"|$)/g),
			].map((m) => m[1].trim());
			assert.ok(times.length >= 3, `two 核准於 and a 連上 in ${said}`);
			for (const t of times) assert.match(t, THIS_YEAR, `a time in ${said}`);
			// The approvals were made in before(): today, near now.
			assert.ok(
				times.some(
					(t) =>
						t.startsWith(`${new Date(approved).getMonth() + 1}/`) ||
						t === dateTime(approved),
				),
				`today's date in ${said}`,
			);
		},
	);

	btest(
		"工單 list: a held place reads 「保留名額至 HH:MM」 [FOX-87 AC4]",
		async (page) => {
			const { id, holdEnd } = await heldTicket("保留名額");
			await reloadTickets(page);
			const row = ticketRow(page, id);
			await row
				.filter({ hasText: `Place held until ${hhmm(holdEnd)}` })
				.waitFor();
			assert.match(
				(await row.textContent()) ?? "",
				/Place held until \d{2}:\d{2}/,
			);
		},
	);

	// Last: NOVA goes offline and stays so.
	btest(
		"工單 list: the Rho's standby reads 「待命（NOVA 離線 12m，滿 30m 接手）」 [FOX-87 AC3]",
		async (page) => {
			// The Rho waits only for a NOVA that was not paused (FOX-178).
			await device?.command(
				"runner.autostart",
				{ on: true },
				undefined,
				"nova",
			);
			await waitFor(() => relay.runnerState("nova").autoStart, "NOVA resumed");
			await live.nova?.stop();
			delete live.nova;
			await waitFor(() => !relay.runnerState("nova").online, "NOVA offline");
			skew += 12 * MIN + 10_000;
			await page.goto("/admin#/tickets");
			await page.reload();
			await page
				.locator("fox-ticket-list div.autostart[data-runner='rho']")
				.waitFor();
			const rhoLine = async () =>
				(await runnerRows(page)).find((r) => r.rho)?.text ?? "";
			const text = await textOf("the Rho's line", rhoLine, /^Rho: standby/);
			assert.match(
				text,
				/^Rho: standby \(NOVA offline 12m, takes over at 30m\)/,
			);
			noChinese(
				text.replace(/^Rho: standby \(NOVA offline /, ""),
				"the standby",
			);
		},
	);
});
