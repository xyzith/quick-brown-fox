/**
 * FOX-103 in the browser: the shared sortable table <fox-table> and the
 * Usage tab built on it. One hub with a NOVA runner (fake claude,
 * auto-start off) and one page paired with it, as in FOX-98's
 * e2e-usage-ui.test.ts: each test empties the hub's tickets and writes
 * its own straight into hub.db; planners go in as `planner.usage` frames.
 * Colours are compared with the computed value of :root's variables
 * (`colorOf`), never with hard-coded rgb strings. One test builds an
 * <fox-table> of its own on the Tickets tab (not Usage) to show the element
 * stands alone.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { ASSETS, colorProblems, cssBlocks } from "../../hub/test/css-colors.ts";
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
import {
	bodyRowBackgrounds,
	dataKeys,
	type FoxTableView,
	foxTableIn,
	readFoxTable,
	rootVar,
	stylesOf,
	USAGE_TABLE,
} from "./fixtures/fox-table.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import { colorOf } from "./fixtures/tag.ts";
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
	usageCells,
	usageIds,
	usageRow,
} from "./fixtures/usage.ts";
import { gitRepo, sleep, tamperTicket, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const DAY = 86_400_000;
const TABLE_VARS = [
	"--table-line",
	"--table-head-bg",
	"--table-row-alt",
	"--table-row-hover",
	"--table-summary-bg",
];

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
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-fox103-"));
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
		await pairInPage(admin.page, controlSocket(paths), "Playwright FOX-103");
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
		emptyHub();
		await fn(admin.page);
		await sleep(100);
		assert.deepEqual(admin.errors, []);
	});

/** Empties the hub's tickets (behind its back; the next load shows none). */
function emptyHub() {
	const db = new DatabaseSync(dbPath);
	try {
		db.exec("DELETE FROM events; DELETE FROM tickets;");
	} finally {
		db.close();
	}
}

type Run = { role: UsageRole; usd: number; tokens: Tokens };

/** A ticket written straight into hub.db: title, updatedAt (`daysAgo`, default 1), NOVA's sessions. */
function addTicket(title: string, runs: Run[] = [], daysAgo = 1): number {
	const id = tickets.create(
		{
			title,
			repo,
			story: `身為擁有者，我想要${title}。`,
			acceptance: ["照做"],
		},
		"user",
	).id;
	tamperTicket(dbPath, id, (t: Ticket) => {
		t.status = "draft";
		t.weight = "light";
		t.updatedAt = new Date(Date.now() - daysAgo * DAY).toISOString();
		if (!runs.length) return;
		const sessions: SessionUsage[] = runs.map((s, i) => ({
			session: `nova-${s.role}-${id}-${i}`,
			...s,
		}));
		const usd = sessions.reduce((a, s) => a + s.usd, 0);
		t.costs = { nova: usd };
		t.costUsd = usd;
		t.usage = {
			nova: {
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
			},
		};
	});
	return id;
}

const ticketRun = (usd: number, tokens: Tokens): Run[] => [
	{ role: "ticket", usd, tokens },
];

/** Planners: NOVA's 3 and 60 days ago, the Rho's 20 days ago. */
const PLANNERS: {
	runner: RunnerId;
	session: string;
	usd: number;
	tokens: Tokens;
	daysAgo: number;
}[] = [
	{
		runner: "nova",
		session: "fox103-plan-nova-3d",
		usd: 0.2,
		tokens: tk(100, 50, 850, 10),
		daysAgo: 3,
	},
	{
		runner: "rho",
		session: "fox103-plan-rho-20d",
		usd: 0.05,
		tokens: tk(10, 0, 90, 5),
		daysAgo: 20,
	},
	{
		runner: "nova",
		session: "fox103-plan-nova-60d",
		usd: 1,
		tokens: tk(1000, 0, 0, 100),
		daysAgo: 60,
	},
];
const plannerAt = new Map<string, string>();

async function sendPlanners() {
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

/** The Usage page loaded and its table a <fox-table>. */
async function usageOnFoxTable(page: Page) {
	await loadUsage(page);
	await foxTableIn(page, USAGE_TABLE);
}

/** The <fox-table> view once `ok` holds for it (retried). */
const viewWhen = (page: Page, sel: string, ok: (v: FoxTableView) => void) =>
	eventually(async () => {
		const v = await readFoxTable(page, sel);
		ok(v);
		return v;
	}, 5000);

/** Adjacent rows differ, every other row matches, and one of the two is `alt`. */
function assertZebra(bgs: string[], alt: string, what: string) {
	assert.ok(bgs.length >= 3, `${what}: at least 3 rows (${bgs.length})`);
	for (let i = 1; i < bgs.length; i++)
		assert.notEqual(bgs[i], bgs[i - 1], `${what}: rows ${i - 1} and ${i}`);
	for (let i = 2; i < bgs.length; i++)
		assert.equal(bgs[i], bgs[i - 2], `${what}: rows ${i - 2} and ${i}`);
	assert.ok(
		bgs.slice(0, 2).includes(alt),
		`${what}: one of ${JSON.stringify(bgs.slice(0, 2))} is --table-row-alt ${alt}`,
	);
}

const HEAD_CELLS = `${USAGE_TABLE} thead th`;
const BODY_CELLS = `${USAGE_TABLE} tbody.table-body tr[data-key] > td`;
const SIDES = ["Top", "Right", "Bottom", "Left"];

describe("the Usage table on <fox-table> (FOX-103)", () => {
	btest(
		"header sort buttons and the ticket ID button read as plain --text, not --accent, no underline; the ID button keeps aria-expanded and toggles the ticket's session rows [FOX-103 AC1]",
		async (page) => {
			const id = addTicket("Expand me", [
				{ role: "ticket", usd: 0.4, tokens: tk(20, 80, 900, 10) },
				{ role: "manager", usd: 0.1, tokens: tk(5, 15, 80, 2) },
			]);
			addTicket("Other", ticketRun(0.1, tk(1, 1, 8, 1)));
			await usageOnFoxTable(page);
			const text = await colorOf(page, "--text");
			const accent = await colorOf(page, "--accent");
			assert.notEqual(text, accent);
			const heads = await stylesOf(page, `${HEAD_CELLS} button`, [
				"color",
				"textDecorationLine",
			]);
			const ids = await stylesOf(
				page,
				`${USAGE_TABLE} tbody.table-body tr[data-key] > th[scope=row] button`,
				["color", "textDecorationLine"],
			);
			assert.ok(heads.length >= 11, `header buttons: ${heads.length}`);
			assert.equal(ids.length, 2, "one ID button per ticket");
			for (const s of [...heads, ...ids]) {
				assert.equal(s.color, text, `colour is --text: ${JSON.stringify(s)}`);
				assert.equal(s.textDecorationLine, "none");
			}
			const button = page.locator(
				`${USAGE_TABLE} tbody.table-body tr[data-key="${id}"] > th[scope=row] button`,
			);
			assert.equal(await button.getAttribute("aria-expanded"), "false");
			await button.click();
			await eventually(async () => {
				assert.equal(await button.getAttribute("aria-expanded"), "true");
				assert.equal(sessionRows(await readUsage(page)).length, 2);
				const v = await readFoxTable(page, USAGE_TABLE);
				assert.equal(v.rows.filter((r) => r.child).length, 2);
			});
			await button.click();
			await eventually(async () => {
				assert.equal(await button.getAttribute("aria-expanded"), "false");
				assert.equal(sessionRows(await readUsage(page)).length, 0);
			});
		},
	);

	btest(
		"header cells have a --table-line border on all four sides on a --table-head-bg background; body cells only a bottom border [FOX-103 AC2]",
		async (page) => {
			addTicket("Alpha", ticketRun(0.1, tk(1, 1, 8, 1)));
			addTicket("Bravo", ticketRun(0.2, tk(2, 2, 16, 2)));
			await usageOnFoxTable(page);
			for (const v of ["--table-line", "--table-head-bg"])
				assert.notEqual(await rootVar(page, v), "", `${v} on :root`);
			const line = await colorOf(page, "--table-line");
			const headBg = await page.evaluate(`(() => {
				const p = document.createElement("span");
				p.style.backgroundColor = "var(--table-head-bg)";
				document.body.append(p);
				const c = getComputedStyle(p).backgroundColor;
				p.remove();
				return c;
			})()`);
			const props = SIDES.flatMap((s) => [
				`border${s}Width`,
				`border${s}Style`,
				`border${s}Color`,
			]);
			const heads = await stylesOf(page, HEAD_CELLS, [
				...props,
				"backgroundColor",
			]);
			assert.ok(heads.length >= 11, `header cells: ${heads.length}`);
			for (const h of heads) {
				for (const s of SIDES) {
					assert.notEqual(h[`border${s}Width`], "0px", `th ${s} width`);
					assert.notEqual(h[`border${s}Style`], "none", `th ${s} style`);
					assert.equal(h[`border${s}Color`], line, `th ${s} colour`);
				}
				assert.equal(h.backgroundColor, headBg, "th background");
			}
			const cells = await stylesOf(page, BODY_CELLS, props);
			assert.ok(cells.length >= 20, `body cells: ${cells.length}`);
			const none = (c: Record<string, string>, s: string) =>
				c[`border${s}Width`] === "0px" || c[`border${s}Style`] === "none";
			for (const c of cells) {
				assert.ok(!none(c, "Bottom"), `td bottom border: ${JSON.stringify(c)}`);
				assert.ok(none(c, "Left"), "no left border");
				assert.ok(none(c, "Right"), "no right border");
			}
		},
	);

	btest(
		"with three tickets, one expanded, every row under the summary (session rows included) alternates its background, one being --table-row-alt; still alternating after folding [FOX-103 AC3]",
		async (page) => {
			const open = addTicket("Has sessions", [
				{ role: "ticket", usd: 0.4, tokens: tk(20, 80, 900, 10) },
				{ role: "manager", usd: 0.1, tokens: tk(5, 15, 80, 2) },
			]);
			addTicket("Second", ticketRun(0.1, tk(1, 1, 8, 1)));
			addTicket("Third", ticketRun(0.2, tk(2, 2, 16, 2)));
			await usageOnFoxTable(page);
			assert.notEqual(await rootVar(page, "--table-row-alt"), "");
			const alt = await page.evaluate(`(() => {
				const p = document.createElement("span");
				p.style.backgroundColor = "var(--table-row-alt)";
				document.body.append(p);
				const c = getComputedStyle(p).backgroundColor;
				p.remove();
				return c;
			})()`);
			await clickUsageRow(page, `FOX-${open}`);
			await viewWhen(page, USAGE_TABLE, (v) =>
				assert.equal(v.rows.length, 5, JSON.stringify(v.rows)),
			);
			assertZebra(
				await bodyRowBackgrounds(page, USAGE_TABLE),
				alt as string,
				"expanded",
			);
			await clickUsageRow(page, `FOX-${open}`);
			await viewWhen(page, USAGE_TABLE, (v) =>
				assert.equal(v.rows.length, 3, JSON.stringify(v.rows)),
			);
			assertZebra(
				await bodyRowBackgrounds(page, USAGE_TABLE),
				alt as string,
				"folded",
			);
		},
	);

	btest(
		"changing --table-line, --table-head-bg and --table-row-alt on :root changes the header borders, header background and the alternate rows [FOX-103 AC4]",
		async (page) => {
			addTicket("Alpha", ticketRun(0.1, tk(1, 1, 8, 1)));
			addTicket("Bravo", ticketRun(0.2, tk(2, 2, 16, 2)));
			addTicket("Charlie", ticketRun(0.3, tk(3, 3, 24, 3)));
			await usageOnFoxTable(page);
			for (const v of TABLE_VARS.slice(0, 3))
				assert.notEqual(await rootVar(page, v), "", `${v} on :root`);
			const NEW: Record<string, string> = {
				"--table-line": "oklch(0.7 0.2 30)",
				"--table-head-bg": "oklch(0.4 0.15 150)",
				"--table-row-alt": "oklch(0.45 0.12 300)",
			};
			const before = {
				line: await colorOf(page, "--table-line"),
				alt: await colorOf(page, "--table-row-alt"),
			};
			try {
				await page.evaluate(
					`(() => { const s = document.documentElement.style; const n = ${JSON.stringify(NEW)}; for (const k in n) s.setProperty(k, n[k]); })()`,
				);
				const line = await colorOf(page, "--table-line");
				const alt = await colorOf(page, "--table-row-alt");
				const headBg = await colorOf(page, "--table-head-bg");
				assert.notEqual(line, before.line);
				assert.notEqual(alt, before.alt);
				const heads = await stylesOf(page, HEAD_CELLS, [
					"borderTopColor",
					"borderRightColor",
					"borderBottomColor",
					"borderLeftColor",
					"backgroundColor",
				]);
				assert.ok(heads.length >= 11);
				for (const h of heads) {
					for (const s of SIDES) assert.equal(h[`border${s}Color`], line);
					assert.equal(h.backgroundColor, headBg);
				}
				assertZebra(await bodyRowBackgrounds(page, USAGE_TABLE), alt, "new");
			} finally {
				await page.evaluate(
					`(() => { for (const k of ${JSON.stringify(Object.keys(NEW))}) document.documentElement.style.removeProperty(k); })()`,
				);
			}
		},
	);

	btest(
		"clicking Cost, Hit rate, Write ratio and Title sorts by it (numbers biggest first, text A to Z), again reverses; aria-sort and the one visible sort icon follow; a ticket without values stays last [FOX-103 AC5]",
		async (page) => {
			// Cost .3 .1 .2; hit 60% 80% 50%; write 30% 10% 5%.
			const bravo = addTicket("Bravo", ticketRun(0.3, tk(100, 300, 600, 1)));
			const alpha = addTicket("Alpha", ticketRun(0.1, tk(100, 100, 800, 1)));
			const delta = addTicket("Delta", ticketRun(0.2, tk(450, 50, 500, 1)));
			const empty = addTicket("Charlie");
			await usageOnFoxTable(page);
			await pickRange(page, "All");
			const cases: [string, string, number[], number[]][] = [
				[
					"Cost",
					"descending",
					[bravo, delta, alpha, empty],
					[alpha, delta, bravo, empty],
				],
				[
					"Hit rate",
					"descending",
					[alpha, bravo, delta, empty],
					[delta, bravo, alpha, empty],
				],
				[
					"Write ratio",
					"descending",
					[bravo, alpha, delta, empty],
					[delta, alpha, bravo, empty],
				],
				[
					"Title",
					"ascending",
					[alpha, bravo, empty, delta],
					[delta, empty, bravo, alpha],
				],
			];
			const check = async (label: string, dir: string, ids: number[]) => {
				const v = await viewWhen(page, USAGE_TABLE, (v) =>
					assert.deepEqual(dataKeys(v), ids.map(String), `${label} ${dir}`),
				);
				assert.deepEqual(usageIds(await readUsage(page)), ids);
				for (const h of v.heads) {
					if (h.label.startsWith(label)) {
						assert.equal(h.sort, dir, `${label}'s aria-sort`);
						assert.deepEqual(
							h.icons,
							dir === "ascending" ? [true, false] : [false, true],
							`${label}'s icons`,
						);
					} else {
						assert.equal(h.sort, null, `${h.label} has no aria-sort`);
						assert.ok(!h.icons.some(Boolean), `${h.label} shows no icon`);
					}
				}
			};
			for (const [label, first, ids, again] of cases) {
				await sortBy(page, label);
				await check(label, first, ids);
				await sortBy(page, label);
				await check(
					label,
					first === "ascending" ? "descending" : "ascending",
					again,
				);
			}
		},
	);

	btest(
		"expanding a ticket, switching the range and reloading keep the three summary rows' figures, the session rows and the range filter as before; the expanded ticket stays expanded after a reload [FOX-103 AC7]",
		async (page) => {
			await sendPlanners();
			const d3 = addTicket(
				"Three days",
				[
					{ role: "ticket", usd: 0.4, tokens: tk(20, 80, 900, 10) },
					{ role: "manager", usd: 0.1, tokens: tk(5, 15, 80, 2) },
				],
				3,
			);
			const d20 = addTicket(
				"Twenty days",
				ticketRun(0.25, tk(10, 40, 950, 5)),
				20,
			);
			await usageOnFoxTable(page);
			const summary = async () => {
				const v = await readFoxTable(page, USAGE_TABLE);
				assert.ok(v.summaryFirst, "tbody.table-summary comes first");
				assert.deepEqual(
					v.summary.map((r) => r[0]),
					["Tickets total", "Planners (all)", "All total"],
				);
				const t = await readUsage(page);
				return ["Tickets total", "Planners (all)", "All total"].map((l) =>
					usageCells(t, usageRow(t, l)),
				);
			};
			// Last 30 days: d3 + d20 (2100 input), planners 3d + 20d (1100), all 3200.
			await eventually(async () =>
				assert.deepEqual(await summary(), [
					expectCells("$0.75", tk(35, 135, 1930, 17), "91.9%", "6.4%"),
					expectCells("$0.25", tk(110, 50, 940, 15), "85.5%", "4.5%"),
					expectCells("$1.00", tk(145, 185, 2870, 32), "89.7%", "5.8%"),
				]),
			);
			await clickUsageRow(page, `FOX-${d3}`);
			const childrenOf = (v: FoxTableView, id: number) => {
				const i = v.rows.findIndex((r) => r.key === String(id));
				assert.ok(i >= 0, `row ${id}`);
				let n = 0;
				while (v.rows[i + 1 + n]?.child) n++;
				return { expanded: v.rows[i].expanded, n };
			};
			await viewWhen(page, USAGE_TABLE, (v) => {
				assert.deepEqual(dataKeys(v), [String(d20), String(d3)]);
				assert.deepEqual(childrenOf(v, d3), { expanded: "true", n: 2 });
			});
			assert.equal(sessionRows(await readUsage(page)).length, 2);
			await pickRange(page, "Last 7 days");
			await viewWhen(page, USAGE_TABLE, (v) => {
				assert.deepEqual(dataKeys(v), [String(d3)]);
				assert.deepEqual(childrenOf(v, d3), { expanded: "true", n: 2 });
			});
			// Last 7 days: d3 only (1100 input), the 3-day planner (1000), all 2100.
			await eventually(async () =>
				assert.deepEqual(await summary(), [
					expectCells("$0.50", tk(25, 95, 980, 12), "89.1%", "8.6%"),
					expectCells("$0.20", tk(100, 50, 850, 10), "85.0%", "5.0%"),
					expectCells("$0.70", tk(125, 145, 1830, 22), "87.1%", "6.9%"),
				]),
			);
			await pickRange(page, "All");
			await viewWhen(page, USAGE_TABLE, (v) =>
				assert.deepEqual(dataKeys(v), [String(d20), String(d3)]),
			);
			// Reload in place (the open tab's button): a new ticket shows, d3 stays open.
			const fresh = addTicket("Fresh", ticketRun(0.01, tk(1, 0, 9, 1)));
			await page
				.locator("nav.tabs")
				.getByRole("button", { name: "Usage", exact: true })
				.click();
			await viewWhen(page, USAGE_TABLE, (v) => {
				assert.ok(dataKeys(v).includes(String(fresh)), "reloaded");
				assert.deepEqual(childrenOf(v, d3), { expanded: "true", n: 2 });
			});
		},
	);
});

describe("a standalone <fox-table> (FOX-103)", () => {
	const SEL = "#fox103-standalone";

	btest(
		"an <fox-table> built on the Tickets tab with a text and a number column, a summary row and expandable rows sorts by a header, reverses, keeps the summary on top and keeps an expanded row open across new data [FOX-103 AC6]",
		async (page) => {
			await page.goto("/admin#/tickets");
			await page.reload();
			await page.locator("fox-tickets").waitFor({ state: "visible" });
			assert.equal(
				await page
					.waitForFunction(`!!customElements.get("fox-table")`, null, {
						timeout: 5000,
					})
					.then(() => true)
					.catch(() => false),
				true,
				"<fox-table> is defined on /admin",
			);
			await page.evaluate(`(() => {
				document.querySelector(${JSON.stringify(SEL)})?.remove();
				const t = document.createElement("fox-table");
				t.id = ${JSON.stringify(SEL.slice(1))};
				t.style.position = "fixed";
				t.style.top = "0";
				t.style.left = "0";
				t.style.zIndex = "1000";
				document.body.append(t);
				t.columns = [
					{ key: "name", label: "Name", text: true, value: (r) => r.name },
					{ key: "n", label: "Count", value: (r) => r.n, cell: (r) => r.n === undefined ? "none" : String(r.n) },
				];
				t.rowKey = (r) => r.name;
				t.sort = { key: "name", dir: 1 };
				t.summary = [{ label: "Sum", span: 1, cells: ["9"] }];
				t.expand = (r) => {
					const tr = document.createElement("tr");
					const td = document.createElement("td");
					td.colSpan = 2;
					td.textContent = r.name + " detail";
					tr.append(td);
					return [tr];
				};
				t.rows = [
					{ name: "bravo", n: 1 },
					{ name: "alpha", n: 5 },
					{ name: "delta" },
					{ name: "charlie", n: 3 },
				];
			})()`);
			try {
				await foxTableIn(page, SEL);
				const sortOf = (v: FoxTableView) =>
					Object.fromEntries(v.heads.map((h) => [h.key, h.sort]));
				const summaryOnTop = (v: FoxTableView) => {
					assert.ok(v.summaryFirst, "tbody.table-summary first");
					assert.deepEqual(v.summary, [["Sum", "9"]]);
				};
				let v = await viewWhen(page, SEL, (v) =>
					assert.deepEqual(dataKeys(v), ["alpha", "bravo", "charlie", "delta"]),
				);
				assert.deepEqual(sortOf(v), { name: "ascending", n: null });
				summaryOnTop(v);
				const head = page.locator(`${SEL} thead th[data-key="n"] button`);
				await head.click();
				v = await viewWhen(page, SEL, (v) =>
					assert.deepEqual(dataKeys(v), ["alpha", "charlie", "bravo", "delta"]),
				);
				assert.deepEqual(sortOf(v), { name: null, n: "descending" });
				summaryOnTop(v);
				await head.click();
				v = await viewWhen(page, SEL, (v) =>
					assert.deepEqual(dataKeys(v), ["bravo", "charlie", "alpha", "delta"]),
				);
				assert.deepEqual(sortOf(v), { name: null, n: "ascending" });
				summaryOnTop(v);
				// The row's button toggles it; so does the row.
				const btn = (k: string) =>
					page.locator(
						`${SEL} tbody.table-body tr[data-key="${k}"] > th[scope=row] button`,
					);
				await btn("bravo").click();
				await viewWhen(page, SEL, (v) =>
					assert.equal(v.rows[1]?.text, "bravo detail"),
				);
				assert.equal(await btn("bravo").getAttribute("aria-expanded"), "true");
				await btn("bravo").click();
				await viewWhen(page, SEL, (v) =>
					assert.ok(!v.rows.some((r) => r.child)),
				);
				await page
					.locator(`${SEL} tbody.table-body tr[data-key="charlie"] > td`)
					.first()
					.click();
				v = await viewWhen(page, SEL, (v) =>
					assert.deepEqual(
						v.rows.map((r) => (r.child ? r.text : r.key)),
						["bravo", "charlie", "charlie detail", "alpha", "delta"],
					),
				);
				assert.equal(
					await btn("charlie").getAttribute("aria-expanded"),
					"true",
				);
				// New data: alpha gone, echo new, charlie still open; still by n ascending.
				await page.evaluate(
					`document.querySelector(${JSON.stringify(SEL)}).rows = [{ name: "charlie", n: 9 }, { name: "echo", n: 2 }, { name: "bravo", n: 4 }]`,
				);
				v = await viewWhen(page, SEL, (v) =>
					assert.deepEqual(
						v.rows.map((r) => (r.child ? r.text : r.key)),
						["echo", "bravo", "charlie", "charlie detail"],
					),
				);
				assert.deepEqual(sortOf(v), { name: null, n: "ascending" });
				summaryOnTop(v);
				assert.equal(
					await btn("charlie").getAttribute("aria-expanded"),
					"true",
				);
				assert.equal(await btn("echo").getAttribute("aria-expanded"), "false");
				assert.equal(await btn("bravo").getAttribute("aria-expanded"), "false");
			} finally {
				await page.evaluate(
					`document.querySelector(${JSON.stringify(SEL)})?.remove()`,
				);
			}
		},
	);
});

describe("app.css colours (FOX-103)", () => {
	test("no colour literal outside :root; the --table-* variables sit on :root derived from theme variables and the table rules use them [FOX-103 AC8]", async () => {
		assert.deepEqual(await colorProblems(ASSETS), []);
		const css = await readFile(new URL("app.css", ASSETS), "utf8");
		const blocks = cssBlocks(css);
		const root = blocks.filter((b) => b.selector === ":root");
		for (const v of TABLE_VARS) {
			const decl = root
				.map((b) => b.body.match(new RegExp(`${v}\\s*:\\s*([^;]+);`))?.[1])
				.find(Boolean);
			assert.ok(decl, `${v} is declared on :root`);
			assert.match(decl, /var\(--/, `${v} is derived from a theme variable`);
			assert.ok(
				blocks.some(
					(b) => b.selector !== ":root" && b.body.includes(`var(${v})`),
				),
				`${v} is used outside :root`,
			);
		}
	});
});
