/**
 * FOX-98 in the browser: the Usage tab (#/usage, <fox-usage>) and the
 * ticket detail's hit rate and write ratio. One hub with a NOVA runner
 * (fake claude, auto-start off) and one page paired with it. Each test
 * empties the hub's tickets and writes its own straight into hub.db
 * (cost, per-runner tokens with their sessions, status, weight, updatedAt),
 * so every number it expects is written out here. Planner rows go in as
 * NOVA's / the Rho's `planner.usage` frames (the hub keeps one row per
 * runner + session); the same four planners in every test that needs them.
 * The protocol half is in e2e-usage.test.ts.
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
	Weight,
} from "@fox/shared";
import type { Page } from "playwright";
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
import { detailSub, ticketHead } from "./fixtures/tickets-ui.ts";
import {
	clickUsageRow,
	eventually,
	expectCells,
	loadUsage,
	pickRange,
	readUsage,
	sessionRows,
	sortBy,
	tk,
	type UsageTable,
	usageCells,
	usageIds,
	usageRow,
	usageView,
} from "./fixtures/usage.ts";
import { gitRepo, sleep, tamperTicket, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const DAY = 86_400_000;

let tmp: string;
let repo: string;
let dbPath: string;
let tickets: TicketStore;
let hub: TestHub | undefined;
let runner: Runner | undefined;
let admin: (AdminPage & { refreshHeaders(): Promise<void> }) | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let paths: RunnerPaths;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-fox98-"));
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
	tickets = new TicketStore(dbPath, undefined, repos);
	hub = await startHub({ web, runners, tickets, repos, log: () => {} });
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
		await pairInPage(admin.page, controlSocket(paths), "Playwright FOX-98");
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
		clearTickets();
		await fn(admin.page);
		await sleep(100);
		assert.deepEqual(admin.errors, []);
	});

/** Empties the hub's tickets (behind its back; the next load shows none). */
function clearTickets() {
	const db = new DatabaseSync(dbPath);
	try {
		db.exec("DELETE FROM events; DELETE FROM tickets;");
	} finally {
		db.close();
	}
}

type SeedSession = { role: UsageRole; usd: number; tokens: Tokens };

/**
 * A ticket written straight into hub.db: its status, weight and updatedAt
 * (`daysAgo`, default 1), and per runner its sessions (their sum is the
 * runner's share) or only a cost (`legacy`: before FOX-98, no tokens).
 */
function seed(o: {
	title: string;
	status?: Ticket["status"];
	weight?: Weight;
	daysAgo?: number;
	runs?: Partial<Record<RunnerId, SeedSession[]>>;
	legacy?: Partial<Record<RunnerId, number>>;
}): number {
	const id = tickets.create(
		{
			title: o.title,
			repo,
			story: `身為擁有者，我想要${o.title}。`,
			acceptance: ["照做"],
		},
		"user",
	).id;
	tamperTicket(dbPath, id, (t) => {
		t.status = o.status ?? "draft";
		t.weight = o.weight ?? "light";
		t.updatedAt = new Date(Date.now() - (o.daysAgo ?? 1) * DAY).toISOString();
		const costs: Partial<Record<RunnerId, number>> = { ...o.legacy };
		const usage: NonNullable<Ticket["usage"]> = {};
		for (const [r, list] of Object.entries(o.runs ?? {}) as [
			RunnerId,
			SeedSession[],
		][]) {
			const sessions: SessionUsage[] = list.map((s, i) => ({
				session: `${r}-${s.role}-${id}-${i}`,
				...s,
			}));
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
		const all = Object.values(costs);
		if (all.length) {
			t.costs = costs;
			t.costUsd = all.reduce((a: number, b) => a + (b ?? 0), 0);
		}
		if (Object.keys(usage).length) t.usage = usage;
	});
	return id;
}

const one = (usd: number, tokens: Tokens, role: UsageRole = "ticket") => [
	{ role, usd, tokens },
];

/** The planners every planner test sees: NOVA's 3 and 60 days ago, the Rho's 20 days ago. */
const PLANNERS: {
	runner: RunnerId;
	session: string;
	usd: number;
	tokens: Tokens;
	daysAgo: number;
}[] = [
	{
		runner: "nova",
		session: "plan-nova-3d",
		usd: 0.2,
		tokens: tk(100, 50, 850, 10),
		daysAgo: 3,
	},
	{
		runner: "rho",
		session: "plan-rho-20d",
		usd: 0.05,
		tokens: tk(10, 0, 90, 5),
		daysAgo: 20,
	},
	{
		runner: "nova",
		session: "plan-nova-60d",
		usd: 1,
		tokens: tk(1000, 0, 0, 100),
		daysAgo: 60,
	},
];
const plannerAt = new Map<string, string>();

/** Each planner's report as its runner's `planner.usage` frame (same `at` each time). */
async function reportPlanners() {
	for (const p of PLANNERS) {
		const at =
			plannerAt.get(p.session) ??
			new Date(Date.now() - p.daysAgo * DAY).toISOString();
		plannerAt.set(p.session, at);
		await (hub as TestHub).relay.onTicket?.(
			{
				t: "ticket",
				rid: `planner-${p.session}`,
				session: p.session,
				op: "planner.usage",
				args: { usd: p.usd, tokens: p.tokens, at },
			},
			p.runner,
		);
	}
}

/** The table once `ok` holds for it (retried), so a render in flight is waited out. */
const tableWhen = (page: Page, ok: (t: UsageTable) => void) =>
	eventually(async () => {
		const t = await readUsage(page);
		ok(t);
		return t;
	});

const tab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true });

describe("the Usage tab (FOX-98)", () => {
	btest(
		"the tab bar has Usage: clicking it goes to #/usage and shows the Usage page; loading #/usage directly shows it too [FOX-98 AC12]",
		async (page) => {
			await page.goto("/admin#/tickets");
			await page.reload();
			await tab(page, "Tickets").waitFor();
			await tab(page, "Usage").click();
			await waitFor(
				() => new URL(page.url()).hash === "#/usage",
				`#/usage (at ${page.url()})`,
			);
			await usageView(page).waitFor({ state: "visible" });
			await page.goto("/admin#/chat");
			await page.reload();
			await tab(page, "Chat").waitFor();
			await loadUsage(page);
			assert.equal(new URL(page.url()).hash, "#/usage");
			assert.ok(await usageView(page).isVisible());
		},
	);

	btest(
		"one row per ticket with ID, Title, Status, Weight, Cost, the four tokens, Hit rate (cacheRead ÷ all input) and Write ratio (cacheWrite ÷ all input) as one-decimal percents, newest id first; Tickets total is their sum [FOX-98 AC4]",
		async (page) => {
			const a = seed({
				title: "用量甲",
				runs: { nova: one(0.5, tk(100, 200, 700, 10)) },
			});
			const b = seed({
				title: "用量乙",
				status: "ready",
				weight: "heavy",
				runs: { nova: one(0.25, tk(10, 40, 950, 5)) },
			});
			const c = seed({
				title: "用量丙",
				runs: { rho: one(1, tk(300, 100, 600, 30)) },
			});
			await loadUsage(page);
			await pickRange(page, "All");
			const t = await tableWhen(page, (t) =>
				assert.deepEqual(usageIds(t), [c, b, a]),
			);
			for (const h of [
				"ID",
				"Title",
				"Status",
				"Weight",
				"Cost",
				"Input",
				"Cache write",
				"Cache read",
				"Output",
				"Hit rate",
				"Write ratio",
			])
				assert.ok(t.headers.includes(h), `header ${h}: ${t.headers}`);
			const rb = usageRow(t, `FOX-${b}`);
			assert.equal(rb[t.headers.indexOf("Title")], "用量乙");
			assert.equal(rb[t.headers.indexOf("Status")], "Approved");
			assert.equal(rb[t.headers.indexOf("Weight")], "Heavy");
			assert.equal(
				usageRow(t, `FOX-${a}`)[t.headers.indexOf("Status")],
				"Draft",
			);
			assert.equal(
				usageRow(t, `FOX-${a}`)[t.headers.indexOf("Weight")],
				"Light",
			);
			assert.deepEqual(
				usageCells(t, usageRow(t, `FOX-${a}`)),
				expectCells("$0.50", tk(100, 200, 700, 10), "70.0%", "20.0%"),
			);
			assert.deepEqual(
				usageCells(t, rb),
				expectCells("$0.25", tk(10, 40, 950, 5), "95.0%", "4.0%"),
			);
			assert.deepEqual(
				usageCells(t, usageRow(t, `FOX-${c}`)),
				expectCells("$1.00", tk(300, 100, 600, 30), "60.0%", "10.0%"),
			);
			// 410 + 340 + 2250 = 3000 input: 2250 / 3000, 340 / 3000.
			assert.deepEqual(
				usageCells(t, usageRow(t, "Tickets total")),
				expectCells("$1.75", tk(410, 340, 2250, 45), "75.0%", "11.3%"),
			);
		},
	);

	btest(
		"clicking a ticket row shows one row per session with its role, the four tokens, cost, hit rate and write ratio; they add up to the ticket's row [FOX-98 AC3]",
		async (page) => {
			const id = seed({
				title: "分 session",
				runs: {
					nova: [
						{ role: "ticket", usd: 0.4, tokens: tk(20, 80, 900, 10) },
						{ role: "manager", usd: 0.1, tokens: tk(5, 15, 80, 2) },
					],
					rho: [{ role: "worker", usd: 0.3, tokens: tk(100, 100, 800, 25) }],
				},
			});
			await loadUsage(page);
			await tableWhen(page, (t) => assert.deepEqual(usageIds(t), [id]));
			assert.equal(sessionRows(await readUsage(page)).length, 0, "folded");
			await clickUsageRow(page, `FOX-${id}`);
			const t = await tableWhen(page, (t) =>
				assert.equal(sessionRows(t).length, 3, JSON.stringify(t.rows)),
			);
			const byRole = (role: string) => {
				const r = sessionRows(t).find((row) => row.includes(role));
				assert.ok(r, `a ${role} row`);
				return usageCells(t, r);
			};
			assert.deepEqual(
				byRole("ticket"),
				expectCells("$0.40", tk(20, 80, 900, 10), "90.0%", "8.0%"),
			);
			assert.deepEqual(
				byRole("manager"),
				expectCells("$0.10", tk(5, 15, 80, 2), "80.0%", "15.0%"),
			);
			assert.deepEqual(
				byRole("worker"),
				expectCells("$0.30", tk(100, 100, 800, 25), "80.0%", "10.0%"),
			);
			// The ticket's row is their sum: 2100 input.
			assert.deepEqual(
				usageCells(t, usageRow(t, `FOX-${id}`)),
				expectCells("$0.80", tk(125, 195, 1780, 37), "84.8%", "9.3%"),
			);
		},
	);

	btest(
		"clicking the Cost, Hit rate or Write ratio header sorts the tickets by it; clicking again reverses [FOX-98 AC5]",
		async (page) => {
			const s1 = seed({
				title: "排序一",
				runs: { nova: one(0.3, tk(100, 300, 600, 1)) },
			});
			const s2 = seed({
				title: "排序二",
				runs: { nova: one(0.1, tk(100, 100, 800, 1)) },
			});
			const s3 = seed({
				title: "排序三",
				runs: { nova: one(0.2, tk(450, 50, 500, 1)) },
			});
			await loadUsage(page);
			await tableWhen(page, (t) => assert.deepEqual(usageIds(t), [s3, s2, s1]));
			// Ascending: cost .1 .2 .3; hit 50% 60% 80%; write 5% 10% 30%.
			const asc: Record<string, number[]> = {
				Cost: [s2, s3, s1],
				"Hit rate": [s3, s1, s2],
				"Write ratio": [s3, s2, s1],
			};
			for (const [name, up] of Object.entries(asc)) {
				const down = up.toReversed();
				await sortBy(page, name);
				const first = usageIds(
					await tableWhen(page, (t) =>
						assert.ok(
							[up, down].some(
								(o) => JSON.stringify(o) === JSON.stringify(usageIds(t)),
							),
							`sorted by ${name}: ${usageIds(t)}`,
						),
					),
				);
				await sortBy(page, name);
				await tableWhen(page, (t) =>
					assert.deepEqual(usageIds(t), first.toReversed(), `${name} again`),
				);
			}
		},
	);

	btest(
		"a ticket with no cost and no tokens (a draft) is listed with — in Cost, the four tokens, Hit rate and Write ratio, never NaN or 0% [FOX-98 AC6]",
		async (page) => {
			const id = seed({ title: "空草稿" });
			await loadUsage(page);
			await pickRange(page, "All");
			const t = await tableWhen(page, (t) =>
				assert.deepEqual(usageIds(t), [id]),
			);
			assert.deepEqual(
				usageCells(t, usageRow(t, `FOX-${id}`)),
				expectCells("—", undefined, "—", "—"),
			);
			assert.doesNotMatch(
				(await usageView(page).textContent()) ?? "",
				/NaN|undefined|Infinity/,
			);
			assert.doesNotMatch(usageRow(t, `FOX-${id}`).join(" | "), /%|\$0/);
		},
	);

	btest(
		"a ticket from before FOX-98 with a cost but no tokens shows its cost and — for the tokens and ratios; the summary's ratios count only the tickets with tokens [FOX-98 AC7]",
		async (page) => {
			const old = seed({ title: "舊工單", legacy: { nova: 2 } });
			const fresh = seed({
				title: "新工單",
				runs: { nova: one(0.5, tk(100, 100, 800, 10)) },
			});
			await loadUsage(page);
			const t = await tableWhen(page, (t) =>
				assert.deepEqual(usageIds(t), [fresh, old]),
			);
			assert.deepEqual(
				usageCells(t, usageRow(t, `FOX-${old}`)),
				expectCells("$2.00", undefined, "—", "—"),
			);
			assert.deepEqual(
				usageCells(t, usageRow(t, "Tickets total")),
				expectCells("$2.50", tk(100, 100, 800, 10), "80.0%", "10.0%"),
			);
		},
	);

	btest(
		"tickets updated 3, 20 and 60 days ago: Last 30 days (the default) lists 2, Last 7 days 1, All 3, the summary counting only those; a reload is back on Last 30 days [FOX-98 AC8]",
		async (page) => {
			const d3 = seed({
				title: "三天前",
				daysAgo: 3,
				runs: { nova: one(0.01, tk(1, 0, 9, 1)) },
			});
			const d20 = seed({
				title: "二十天前",
				daysAgo: 20,
				runs: { nova: one(0.02, tk(2, 0, 18, 2)) },
			});
			const d60 = seed({
				title: "六十天前",
				daysAgo: 60,
				runs: { nova: one(0.04, tk(4, 0, 36, 4)) },
			});
			const total = (t: UsageTable) =>
				usageCells(t, usageRow(t, "Tickets total"));
			await loadUsage(page);
			let t = await tableWhen(page, (t) =>
				assert.deepEqual(usageIds(t), [d20, d3]),
			);
			assert.deepEqual(
				total(t),
				expectCells("$0.03", tk(3, 0, 27, 3), "90.0%", "0.0%"),
			);
			await pickRange(page, "Last 7 days");
			t = await tableWhen(page, (t) => assert.deepEqual(usageIds(t), [d3]));
			assert.deepEqual(
				total(t),
				expectCells("$0.01", tk(1, 0, 9, 1), "90.0%", "0.0%"),
			);
			await pickRange(page, "All");
			t = await tableWhen(page, (t) =>
				assert.deepEqual(usageIds(t), [d60, d20, d3]),
			);
			assert.deepEqual(
				total(t),
				expectCells("$0.07", tk(7, 0, 63, 7), "90.0%", "0.0%"),
			);
			await loadUsage(page);
			await tableWhen(page, (t) => assert.deepEqual(usageIds(t), [d20, d3]));
		},
	);

	btest(
		"Planners (all) sums NOVA's and the Rho's planners in range (cost, the four tokens, hit rate, write ratio), does not expand, counts a repeated report once; All total is Tickets total plus Planners (all) [FOX-98 AC9]",
		async (page) => {
			await reportPlanners();
			await reportPlanners(); // the same reports again: counted once
			const id = seed({
				title: "加總",
				runs: { nova: one(0.5, tk(100, 100, 800, 10)) },
			});
			await loadUsage(page);
			// Last 30 days: NOVA's 3-day planner and the Rho's 20-day one (1100 input).
			const t = await tableWhen(page, (t) => {
				assert.deepEqual(usageIds(t), [id]);
				assert.deepEqual(
					usageCells(t, usageRow(t, "Planners (all)")),
					expectCells("$0.25", tk(110, 50, 940, 15), "85.5%", "4.5%"),
				);
			});
			assert.deepEqual(
				usageCells(t, usageRow(t, "Tickets total")),
				expectCells("$0.50", tk(100, 100, 800, 10), "80.0%", "10.0%"),
			);
			// 2100 input: 1740 / 2100, 150 / 2100.
			assert.deepEqual(
				usageCells(t, usageRow(t, "All total")),
				expectCells("$0.75", tk(210, 150, 1740, 25), "82.9%", "7.1%"),
			);
			const rows = t.rows.length;
			await clickUsageRow(page, "Planners (all)");
			await sleep(300);
			const after = await readUsage(page);
			assert.equal(after.rows.length, rows, "nothing opened under it");
			assert.equal(sessionRows(after).length, 0);
		},
	);

	btest(
		"planners last active 3 and 20 days ago: Last 7 days counts only the first in Planners (all), Last 30 days both [FOX-98 AC10]",
		async (page) => {
			await reportPlanners();
			await loadUsage(page);
			const planners = (t: UsageTable) =>
				usageCells(t, usageRow(t, "Planners (all)"));
			await pickRange(page, "Last 7 days");
			await tableWhen(page, (t) =>
				assert.deepEqual(
					planners(t),
					expectCells("$0.20", tk(100, 50, 850, 10), "85.0%", "5.0%"),
				),
			);
			await pickRange(page, "Last 30 days");
			await tableWhen(page, (t) =>
				assert.deepEqual(
					planners(t),
					expectCells("$0.25", tk(110, 50, 940, 15), "85.5%", "4.5%"),
				),
			);
		},
	);
});

describe("the ticket detail's cache figures (FOX-98)", () => {
	btest(
		"a ticket with tokens: its detail shows · hit and · write after · cost; one with only a cost shows neither [FOX-98 AC11]",
		async (page) => {
			// 1000 input: 921 read, 34 written.
			const id = seed({
				title: "詳情的比率",
				runs: { nova: one(1.23, tk(45, 34, 921, 7)) },
			});
			const old = seed({ title: "沒有分項", legacy: { nova: 0.5 } });
			for (const [n, want] of [
				[id, " · cost $1.23 · hit 92.1% · write 3.4%"],
				[old, " · cost $0.50"],
			] as const) {
				await page.goto(`/admin#/tickets/FOX-${n}`);
				await page.reload();
				await ticketHead(page, n).waitFor();
				await eventually(async () => {
					const sub = (await detailSub(page).textContent()) ?? "";
					assert.ok(sub.includes(want), `FOX-${n}: ${JSON.stringify(sub)}`);
					if (n === old) assert.doesNotMatch(sub, /hit|write/);
				});
			}
		},
	);
});
