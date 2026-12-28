/**
 * FOX-171 end to end: the Daily tests tab's report. Above the history list,
 * one status row per repo (`.daily-repo`: name, time of its newest record,
 * All passed / Failed / Did not run); a failing row opens to its failures
 * grouped by ticket (FOX-N linked, the ticket's title, the failed ACn) and
 * the untagged ones (name and suite); a row that did not run opens to the
 * reason. Each test its own hub (hub.db file) with records seeded through
 * its DailyStore and tickets through its TicketStore, a NOVA runner to pair
 * the page with, in headless Chromium.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type DailyPart,
	type DailyRecord,
	dateTimeText,
	type Repo,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import { DailyStore } from "../../hub/src/daily.ts";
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
import { startHub } from "./fixtures/hub.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const HOUR = 3600_000;

const repos: Repo[] = [
	{ name: "fox", path: "/srv/report/fox" },
	{ name: "other-repo", path: "/srv/report/other-repo" },
	{ name: "third-repo", path: "/srv/report/third-repo" },
];

let tmp: string;
let web: Awaited<ReturnType<typeof webDirs>>;
let n = 0;

interface Report {
	daily: DailyStore;
	tickets: TicketStore;
	page: Page;
	admin: AdminPage;
	close(): Promise<void>;
}
let current: Report | undefined;

const passed = (pass = 5): DailyPart => ({
	pass,
	fail: 0,
	skip: 0,
	ok: true,
	failed: [],
	tail: "",
});
const failing = (failed: string[], pass = 3): DailyPart => ({
	pass,
	fail: failed.length,
	skip: 0,
	ok: false,
	failed,
	tail: `not ok - ${failed[0]}\nfailing tail`,
});
/** A suite that never got going: no counts, the reason as its tail. */
const notRun = (tail: string): DailyPart => ({
	pass: 0,
	fail: 0,
	skip: 0,
	ok: false,
	failed: [],
	tail,
});

/** A base time well in the past, on a whole hour. */
const baseTime = () => Math.floor((Date.now() - 3 * 24 * HOUR) / HOUR) * HOUR;

/** A record of `repo` at `at` (ms), as a runner would have sent it. */
const record = (
	r: Report,
	repo: string,
	at: number,
	parts: { unit?: DailyPart; e2e?: DailyPart; commit?: string } = {},
): DailyRecord =>
	r.daily.add(
		{
			repo,
			commit: parts.commit ?? "ab".repeat(20),
			at: new Date(at).toISOString(),
			unit: parts.unit ?? passed(),
			e2e: parts.e2e ?? passed(),
		},
		"nova",
	);

/** A hub, a NOVA runner and a page paired with it; records seeded by `seed` before the tab opens. */
async function report(seed: (r: Report) => void | Promise<void>) {
	const dir = join(tmp, `r${++n}`);
	await mkdir(dir, { recursive: true });
	const db = join(dir, "hub.db");
	const runners = new RunnerStore(db);
	const tickets = new TicketStore(db, undefined, repos);
	const daily = new DailyStore(db);
	const paths: RunnerPaths = {
		configDir: join(dir, "config"),
		stateDir: join(dir, "state"),
	};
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
	const hub = await startHub({
		web,
		tickets,
		runners,
		daily,
		repos,
		log: () => {},
	});
	const runner = new Runner({
		paths,
		repos,
		home: join(dir, "home"),
		hubUrl: `${hub.base}/runner/ws`,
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
	await runner.start();
	await waitFor(
		() => hub.relay.runnerState("nova").autoStart !== undefined,
		"NOVA online",
	);
	const r = { daily, tickets } as Report;
	r.close = async () => {
		await r.admin?.context.close();
		await runner.stop();
		hub.made.close();
		(hub.server as import("node:http").Server).closeAllConnections();
		hub.server.close();
		daily.close();
	};
	current = r;
	await seed(r);
	await launchBrowser();
	r.admin = await openAdmin(hub.http, ownerHeaders);
	r.page = r.admin.page;
	await pairInPage(r.page, controlSocket(paths), "Playwright");
	await r.page.locator("nav.tabs").waitFor({ state: "visible" });
	await r.page
		.locator("nav.tabs")
		.getByRole("button", { name: "Daily tests" })
		.click();
	await r.page.locator("fox-daily").waitFor({ state: "visible" });
	return r;
}

/** The status row of `repo` (it must exist). */
async function repoRow(page: Page, repo: string): Promise<Locator> {
	const row = page.locator("fox-daily .daily-repo").filter({
		has: page.locator(".daily-repo-name", {
			hasText: new RegExp(`^\\s*${repo}\\s*$`),
		}),
	});
	await row.first().waitFor({ state: "visible" });
	assert.equal(await row.count(), 1, `one status row for ${repo}`);
	return row;
}

/** What a locator shows, as the owner reads it (trimmed). */
const shownText = async (l: Locator) =>
	(await l.allInnerTexts()).join("\n").trim();

/** Opens a status row (a <details>: its summary). */
async function openRow(row: Locator) {
	await row.locator("summary").first().click();
}

/** The page logged no errors. */
async function noErrors(r: Report) {
	await sleep(100);
	assert.deepEqual(r.admin.errors, []);
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-daily-report-"));
	web = await webDirs();
	await buildWeb(web);
});

afterEach(async () => {
	await current?.close();
	current = undefined;
});

after(async () => {
	await closeBrowser();
	await rm(tmp, { recursive: true, force: true });
	await rm(web.distDir, { recursive: true, force: true });
});

describe("the Daily tests tab's per-repo report (FOX-171)", () => {
	test("fox's newest record all passed, other-repo's has a failure: one status row each, with the repo's name, its newest record's time, All passed and Failed [FOX-171 AC1]", async () => {
		const base = baseTime();
		let foxAt = "";
		let otherAt = "";
		const r = await report((r) => {
			// Older records that the newest ones override.
			record(r, "fox", base, { e2e: failing(["an old failure"]) });
			record(r, "other-repo", base + HOUR);
			foxAt = record(r, "fox", base + 2 * HOUR).at;
			otherAt = record(r, "other-repo", base + 3 * HOUR, {
				unit: failing(["adds up"]),
			}).at;
		});
		const rows = r.page.locator("fox-daily .daily-repo");
		await rows.first().waitFor({ state: "visible" });
		assert.equal(await rows.count(), 2, "one row per repo with records");

		const fox = await repoRow(r.page, "fox");
		assert.equal(
			await shownText(fox.locator(".daily-repo-state")),
			"All passed",
		);
		assert.equal(
			await shownText(fox.locator(".daily-repo-at")),
			dateTimeText(foxAt),
		);

		const other = await repoRow(r.page, "other-repo");
		assert.equal(await shownText(other.locator(".daily-repo-state")), "Failed");
		assert.equal(
			await shownText(other.locator(".daily-repo-at")),
			dateTimeText(otherAt),
		);
		await noErrors(r);
	});

	test("two failed e2e tests tagged with AC1 and AC3 of an existing ticket FOX-N: opening the repo shows one FOX-N group linked to #/tickets/FOX-N with the ticket's title and AC1 and AC3 [FOX-171 AC2]", async () => {
		let id = 0;
		const title = "The list shows every row";
		const r = await report((r) => {
			id = r.tickets.create(
				{
					title,
					repo: "fox",
					story: "As the owner I want the list.",
					acceptance: [
						"Given a, When b, Then c",
						"Given d, When e, Then f",
						"Given g, When h, Then i",
					],
				},
				"user",
			).id;
			record(r, "fox", baseTime(), {
				e2e: failing([
					`the list shows three rows [FOX-${id} AC1]`,
					`the list keeps its order [FOX-${id} AC3]`,
				]),
			});
		});
		const row = await repoRow(r.page, "fox");
		assert.equal(await shownText(row.locator(".daily-repo-state")), "Failed");
		await openRow(row);
		const groups = row.locator(".daily-ticket");
		await groups.first().waitFor({ state: "visible" });
		assert.equal(await groups.count(), 1, "one group for the one ticket");
		const group = groups.first();
		const link = group.locator(`a[href="#/tickets/FOX-${id}"]`);
		await link.waitFor({ state: "visible" });
		assert.equal(await shownText(link), `FOX-${id}`);
		const text = await shownText(group);
		assert.ok(text.includes(title), `the ticket's title: ${text}`);
		assert.match(text, /\bAC1\b/);
		assert.match(text, /\bAC3\b/);
		assert.doesNotMatch(text, /\bAC2\b/);
		assert.equal(
			await row.locator(".daily-untagged").count(),
			0,
			"no untagged group when every failure is tagged",
		);
		await noErrors(r);
	});

	test("a failed unit test with no tag: opening the repo lists its name in the group with no ticket, marked unit [FOX-171 AC3]", async () => {
		const name = "parses an empty config";
		const r = await report((r) => {
			record(r, "other-repo", baseTime(), { unit: failing([name]) });
		});
		const row = await repoRow(r.page, "other-repo");
		await openRow(row);
		const untagged = row.locator(".daily-untagged");
		await untagged.waitFor({ state: "visible" });
		const item = untagged.getByText(name).first();
		await item.waitFor({ state: "visible" });
		const text = await shownText(untagged);
		assert.match(text, /\bunit\b/, `the suite is named: ${text}`);
		assert.doesNotMatch(text, /\be2e\b/, `only the unit suite: ${text}`);
		assert.equal(await row.locator(".daily-ticket").count(), 0);
		await noErrors(r);
	});

	test("a repo whose newest record did not run (worktree setup failed): its row says Did not run and opening it shows the reason [FOX-171 AC4]", async () => {
		const reason = "worktree setup failed: npm ci exited 1 (REASON-MARK)";
		const r = await report((r) => {
			record(r, "third-repo", baseTime(), {
				unit: notRun(reason),
				e2e: notRun(reason),
			});
		});
		const row = await repoRow(r.page, "third-repo");
		assert.equal(
			await shownText(row.locator(".daily-repo-state")),
			"Did not run",
		);
		const shown = row.getByText("REASON-MARK").first();
		await openRow(row);
		await shown.waitFor({ state: "visible" });
		await noErrors(r);
	});

	test("two repos with two records each: below the status rows the history lists all four newest first, each with its repo's name [FOX-171 AC5]", async () => {
		const base = baseTime();
		const r = await report((r) => {
			record(r, "fox", base, { commit: "1".repeat(40) });
			record(r, "other-repo", base + HOUR, { commit: "2".repeat(40) });
			record(r, "fox", base + 2 * HOUR, { commit: "3".repeat(40) });
			record(r, "other-repo", base + 3 * HOUR, {
				commit: "4".repeat(40),
				e2e: failing(["the page shows the list"]),
			});
		});
		await repoRow(r.page, "fox");
		const rows = r.page.locator("fox-daily ul.daily-list > li.daily-row");
		await waitFor(async () => (await rows.count()) === 4, "four history rows");
		const commits = await rows.locator(".daily-commit").allInnerTexts();
		assert.deepEqual(
			commits.map((c) => c.trim()),
			["44444444", "33333333", "22222222", "11111111"],
			"newest first",
		);
		const names = await rows.locator(".daily-row-repo").allInnerTexts();
		assert.deepEqual(
			names.map((t) => t.trim()),
			["other-repo", "fox", "other-repo", "fox"],
		);
		// The status rows come before (above) the history list.
		const above = await r.page.evaluate(() => {
			const status = document.querySelector("fox-daily .daily-repo");
			const list = document.querySelector("fox-daily ul.daily-list");
			return Boolean(
				status &&
					list &&
					status.compareDocumentPosition(list) &
						Node.DOCUMENT_POSITION_FOLLOWING,
			);
		});
		assert.ok(above, "the status rows are above the history list");
		await noErrors(r);
	});
});
