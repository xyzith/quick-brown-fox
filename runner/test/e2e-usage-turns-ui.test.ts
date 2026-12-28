/**
 * FOX-114 in the browser: the Usage tab's Turns and Peak context columns
 * and the ticket detail's per-session line. One hub with a NOVA runner
 * (fake claude, auto-start off) and one page paired with it. Each test
 * empties the hub's tickets and planner rows and writes its own tickets
 * straight into hub.db (per-runner sessions with or without turns and
 * peakContext, and the ticket's session list); planner rows go in as
 * `planner.usage` frames. The protocol half is in e2e-usage-turns.test.ts.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type {
	Repo,
	RunnerId,
	SessionUsage,
	Ticket,
	Tokens,
	UsageRole,
} from "@fox/shared";
import type { Page } from "playwright";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { PlannerUsageStore } from "../../hub/src/usage.ts";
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
import { ticketDetail, ticketHead } from "./fixtures/tickets-ui.ts";
import {
	cellOf,
	clickUsageRow,
	eventually,
	loadUsage,
	readUsage,
	sessionRows,
	tk,
	type UsageTable,
	usageIds,
	usageRow,
} from "./fixtures/usage.ts";
import { gitRepo, sleep, tamperTicket, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const DAY = 86_400_000;

let tmp: string;
let repo: string;
let dbPath: string;
let usageDb: string;
let tickets: TicketStore;
let hub: TestHub | undefined;
let runner: Runner | undefined;
let admin: (AdminPage & { refreshHeaders(): Promise<void> }) | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let paths: RunnerPaths;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-fox114-"));
	repo = await gitRepo(join(tmp, "repo"));
	const repos: Repo[] = [{ name: repo, path: repo }];
	web = await webDirs();
	const built = buildWeb(web);
	const runners = new RunnerStore(join(tmp, "hub.db"));
	paths = { configDir: join(tmp, "nova-config"), stateDir: join(tmp, "nova") };
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	runners.add(
		(await loadOrCreateRunnerKey(paths.configDir)).pub,
		"NOVA",
		"nova",
	);
	dbPath = join(tmp, "tickets.db");
	usageDb = join(tmp, "usage.db");
	tickets = new TicketStore(dbPath, undefined, repos);
	hub = await startHub({
		web,
		runners,
		tickets,
		repos,
		plannerUsage: new PlannerUsageStore(usageDb),
		log: () => {},
	});
	runner = new Runner({
		paths,
		hubUrl: `${hub.base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "runner.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		slashProbeTimeoutMs: 1500,
		selfCheckIntervalMs: 3600_000,
		quotaProbeIdleMs: 3600_000,
	});
	await runner.start();
	const relay = hub.relay;
	await waitFor(
		() => relay.runnerState("nova").autoStart !== undefined,
		"NOVA online and reported",
	);
	await built;
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(hub.http, ownerHeaders);
		await pairInPage(admin.page, controlSocket(paths), "Playwright FOX-114");
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
	} catch {
		// Each test fails on its own (launchBrowser says why).
	}
});

after(async () => {
	await admin?.context.close().catch(() => {});
	await closeBrowser();
	await runner?.stop();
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
		clearAll();
		await fn(admin.page);
		await sleep(100);
		assert.deepEqual(admin.errors, []);
	});

/** Empties the hub's tickets and planner rows (behind its back). */
function clearAll() {
	for (const [file, sql] of [
		[dbPath, "DELETE FROM events; DELETE FROM tickets;"],
		[usageDb, "DELETE FROM planner_usage;"],
	]) {
		const db = new DatabaseSync(file);
		try {
			db.exec(sql);
		} finally {
			db.close();
		}
	}
}

type SeedSession = {
	session: string;
	role: UsageRole;
	usd: number;
	tokens: Tokens;
	turns?: number;
	peakContext?: number;
};

/**
 * A draft ticket updated a day ago, written straight into hub.db: per
 * runner its sessions (their sum is the runner's share); the ticket's
 * session list is every one of them, in order, plus `extra`.
 */
function seed(
	title: string,
	runs: Partial<Record<RunnerId, SeedSession[]>>,
	extra: string[] = [],
): number {
	const id = tickets.create(
		{
			title,
			repo,
			story: `身為擁有者，我想要${title}。`,
			acceptance: ["照做"],
		},
		"user",
	).id;
	tamperTicket(dbPath, id, (t) => {
		t.updatedAt = new Date(Date.now() - DAY).toISOString();
		const costs: Partial<Record<RunnerId, number>> = {};
		const usage: NonNullable<Ticket["usage"]> = {};
		const ids: string[] = [];
		for (const [r, list] of Object.entries(runs) as [
			RunnerId,
			SeedSession[],
		][]) {
			const sessions = list as SessionUsage[];
			ids.push(...sessions.map((s) => s.session));
			costs[r] = sessions.reduce((a, s) => a + s.usd, 0);
			usage[r] = {
				tokens: sessions.reduce(
					(a, s) =>
						tk(
							a.input + s.tokens.input,
							a.cacheWrite + s.tokens.cacheWrite,
							a.cacheRead + s.tokens.cacheRead,
							a.output + s.tokens.output,
						),
					tk(0, 0, 0, 0),
				),
				sessions,
			};
		}
		t.costs = costs;
		t.costUsd = Object.values(costs).reduce((a: number, b) => a + (b ?? 0), 0);
		t.usage = usage;
		t.sessions = [...ids, ...extra];
	});
	return id;
}

/** Planner rows as their runners' `planner.usage` frames (two days ago). */
async function reportPlanners(
	list: {
		runner: RunnerId;
		session: string;
		turns?: number;
		peakContext?: number;
	}[],
) {
	const at = new Date(Date.now() - 2 * DAY).toISOString();
	for (const p of list)
		await (hub as TestHub).relay.onTicket?.(
			{
				t: "ticket",
				rid: `planner-${p.session}`,
				session: p.session,
				op: "planner.usage",
				args: {
					usd: 0.1,
					tokens: tk(10, 10, 80, 1),
					at,
					...(p.turns !== undefined && { turns: p.turns }),
					...(p.peakContext !== undefined && { peakContext: p.peakContext }),
				},
			},
			p.runner,
		);
}

/** The table once `ok` holds for it (retried), so a render in flight is waited out. */
const tableWhen = (page: Page, ok: (t: UsageTable) => void) =>
	eventually(async () => {
		const t = await readUsage(page);
		ok(t);
		return t;
	});

/** Turns and Peak context of `row`. */
const turnCells = (t: UsageTable, row: string[]) => ({
	turns: cellOf(t, row, "Turns"),
	peak: cellOf(t, row, "Peak context"),
});

/** The session row whose cells include `role`. */
function sessionRow(t: UsageTable, role: string): string[] {
	const r = sessionRows(t).find((row) => row.includes(role));
	assert.ok(r, `a ${role} row in ${JSON.stringify(t.rows)}`);
	return r;
}

/** The detail's Session card lines: each session's link text and its sub line. */
async function sessionLines(page: Page, id: number) {
	await page.goto(`/admin#/tickets/FOX-${id}`);
	await page.reload();
	await ticketHead(page, id).waitFor();
	const card = ticketDetail(page).locator("section.card-session");
	await card.waitFor();
	return card.locator("div.ticket-session").evaluateAll((els) =>
		els.map((e) => ({
			link: (e.querySelector("a.link")?.textContent ?? "").trim(),
			sub: (e.querySelector("span.sub")?.textContent ?? "")
				.replace(/\s+/g, " ")
				.trim(),
		})),
	);
}

const T1 = tk(20, 80, 900, 10);

describe("turns and peak context in the web UI (FOX-114)", () => {
	btest(
		"the Usage table ends with Turns and Peak context: each session row shows its own, the ticket row the sum of turns and the largest peak, and Tickets total, Planners (all) and All total likewise [FOX-114 AC2]",
		async (page) => {
			const id = seed("輪數表格", {
				nova: [
					{
						session: "sess-nova-ticket",
						role: "ticket",
						usd: 0.4,
						tokens: T1,
						turns: 12,
						peakContext: 345_678,
					},
					{
						session: "sess-nova-manager",
						role: "manager",
						usd: 0.1,
						tokens: T1,
						turns: 3,
						peakContext: 9_000,
					},
				],
				rho: [
					{
						session: "sess-rho-worker",
						role: "worker",
						usd: 0.3,
						tokens: T1,
						turns: 1_005,
						peakContext: 400_001,
					},
				],
			});
			const other = seed("另一張", {
				nova: [
					{
						session: "sess-other",
						role: "ticket",
						usd: 0.1,
						tokens: T1,
						turns: 7,
						peakContext: 50_000,
					},
				],
			});
			await reportPlanners([
				{ runner: "nova", session: "plan-a", turns: 4, peakContext: 120_000 },
				{ runner: "rho", session: "plan-b", turns: 6, peakContext: 450_500 },
			]);
			await loadUsage(page);
			let t = await tableWhen(page, (t) =>
				assert.deepEqual(usageIds(t), [other, id]),
			);
			assert.deepEqual(
				t.headers.slice(-2),
				["Turns", "Peak context"],
				`headers ${JSON.stringify(t.headers)}`,
			);
			assert.deepEqual(turnCells(t, usageRow(t, `FOX-${id}`)), {
				turns: "1,020",
				peak: "400,001",
			});
			assert.deepEqual(turnCells(t, usageRow(t, `FOX-${other}`)), {
				turns: "7",
				peak: "50,000",
			});
			assert.deepEqual(turnCells(t, usageRow(t, "Tickets total")), {
				turns: "1,027",
				peak: "400,001",
			});
			assert.deepEqual(turnCells(t, usageRow(t, "Planners (all)")), {
				turns: "10",
				peak: "450,500",
			});
			assert.deepEqual(turnCells(t, usageRow(t, "All total")), {
				turns: "1,037",
				peak: "450,500",
			});

			await clickUsageRow(page, `FOX-${id}`);
			t = await tableWhen(page, (t) =>
				assert.equal(sessionRows(t).length, 3, JSON.stringify(t.rows)),
			);
			assert.deepEqual(turnCells(t, sessionRow(t, "ticket")), {
				turns: "12",
				peak: "345,678",
			});
			assert.deepEqual(turnCells(t, sessionRow(t, "manager")), {
				turns: "3",
				peak: "9,000",
			});
			assert.deepEqual(turnCells(t, sessionRow(t, "worker")), {
				turns: "1,005",
				peak: "400,001",
			});
		},
	);

	btest(
		"the ticket detail's Session card shows each session's link with 「Turns n · Peak context n」 [FOX-114 AC2]",
		async (page) => {
			const id = seed("詳情輪數", {
				nova: [
					{
						session: "aaaa1111-0000-4000-8000-000000000001",
						role: "ticket",
						usd: 0.4,
						tokens: T1,
						turns: 12,
						peakContext: 345_678,
					},
				],
				rho: [
					{
						session: "bbbb2222-0000-4000-8000-000000000002",
						role: "ticket",
						usd: 0.2,
						tokens: T1,
						turns: 1_234,
						peakContext: 9,
					},
				],
			});
			await eventually(async () =>
				assert.deepEqual(await sessionLines(page, id), [
					{ link: "aaaa1111", sub: "Turns 12 · Peak context 345,678" },
					{ link: "bbbb2222", sub: "Turns 1,234 · Peak context 9" },
				]),
			);
		},
	);

	btest(
		"usage reported without turns and peakContext (an old runner, an old planner): its session and ticket rows and the summary rows show — in Turns and Peak context, the detail 「Turns — · Peak context —」, never NaN or 0 [FOX-114 AC3]",
		async (page) => {
			const id = seed(
				"舊格式",
				{
					nova: [
						{
							session: "cccc3333-0000-4000-8000-000000000003",
							role: "ticket",
							usd: 0.4,
							tokens: T1,
						},
					],
				},
				// A session with no usage share at all.
				["dddd4444-0000-4000-8000-000000000004"],
			);
			await reportPlanners([{ runner: "nova", session: "plan-old" }]);
			await loadUsage(page);
			let t = await tableWhen(page, (t) => assert.deepEqual(usageIds(t), [id]));
			const dash = { turns: "—", peak: "—" };
			for (const label of [
				`FOX-${id}`,
				"Tickets total",
				"Planners (all)",
				"All total",
			])
				assert.deepEqual(turnCells(t, usageRow(t, label)), dash, label);
			// Tokens and cost as before.
			assert.equal(cellOf(t, usageRow(t, `FOX-${id}`), "Cost"), "$0.40");
			await clickUsageRow(page, `FOX-${id}`);
			t = await tableWhen(page, (t) =>
				assert.equal(sessionRows(t).length, 1, JSON.stringify(t.rows)),
			);
			assert.deepEqual(turnCells(t, sessionRow(t, "ticket")), dash);
			assert.doesNotMatch(
				(await page.locator("fox-usage").textContent()) ?? "",
				/NaN|undefined|Infinity/,
			);

			await eventually(async () =>
				assert.deepEqual(await sessionLines(page, id), [
					{ link: "cccc3333", sub: "Turns — · Peak context —" },
					{ link: "dddd4444", sub: "Turns — · Peak context —" },
				]),
			);
		},
	);
});
