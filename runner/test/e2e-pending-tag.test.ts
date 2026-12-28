/**
 * FOX-170 end to end: a running ticket that gave up its runner slot for a
 * test job (FOX-161 `waitingTest`, not `due`) shows the status tag Pending
 * in the 工單 list and detail, and the runner's line over the list says
 * 「running N/M · K pending」. One hub, a NOVA runner (auto-start off,
 * limit 1 by default) and the page paired with it; tickets are seeded
 * through the TicketStore and the hub.db (tamperTicket), then reloaded.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Repo, WaitingTest } from "@fox/shared";
import type { Page } from "playwright";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import { buildWeb, closeBrowser, webDirs } from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import {
	detailSub,
	openTicket,
	pairedPage,
	reloadTickets,
	runnerRows,
	STATUS_TAG,
	ticketRow,
} from "./fixtures/tickets-ui.ts";
import { gitRepo, tamperTicket, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

let tmp: string;
let repo: string;
let hub: TestHub | undefined;
let tickets: TicketStore;
let runner: Runner | undefined;
let paths: RunnerPaths;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let dbPath: string;

const page = pairedPage(
	() => hub?.http ?? "",
	ownerHeaders,
	() => controlSocket(paths),
);

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-pending-"));
	repo = await gitRepo(join(tmp, "repo"));
	const repos: Repo[] = [{ name: repo, path: repo }];
	const store = new RunnerStore(join(tmp, "hub.db"));
	dbPath = join(tmp, "tickets.db");
	tickets = new TicketStore(dbPath, undefined, repos);
	web = await webDirs();
	const built = buildWeb(web);
	hub = await startHub({ web, runners: store, tickets, repos, log: () => {} });

	paths = { configDir: join(tmp, "config"), stateDir: join(tmp, "state") };
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	const key = await loadOrCreateRunnerKey(paths.configDir);
	store.add(key.pub, "NOVA", "nova");
	const base = hub.base;
	runner = new Runner({
		paths,
		hubUrl: `${base}/runner/ws`,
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
});

after(async () => {
	await closeBrowser();
	await runner?.stop();
	hub?.made.close();
	hub?.server.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

/** Every running ticket of earlier tests cancelled, so the counts are this test's. */
function clearRunning() {
	for (const t of tickets.list())
		if (t.status === "running")
			tamperTicket(dbPath, t.id, (x) => {
				x.status = "cancelled";
				x.waitingTest = undefined;
			});
}

/** A ticket running on NOVA; with `wait`, waiting for its e2e job (NOVA offline). */
function running(title: string, wait?: Partial<WaitingTest>): number {
	const id = tickets.create(
		{
			title,
			repo,
			story: `As the owner I want ${title}.`,
			acceptance: [`Given ${title}, When I look, Then it shows`],
		},
		"user",
	).id;
	tamperTicket(dbPath, id, (t) => {
		t.status = "running";
		t.ranOn = "nova";
		if (wait)
			t.waitingTest = {
				job: `job-${id}`,
				kind: "e2e",
				runners: ["nova"],
				since: new Date().toISOString(),
				...wait,
			};
	});
	return id;
}

/** The status tag's text in ticket `id`'s list row. */
const rowTag = (p: Page, id: number) =>
	ticketRow(p, id).locator(`span.sub ${STATUS_TAG}`).first().textContent();
/** The status tag's text in the open detail's head. */
const detailTag = (p: Page) =>
	detailSub(p).locator(STATUS_TAG).first().textContent();
/** NOVA's line over the list. */
async function novaLine(p: Page) {
	const rows = await runnerRows(p);
	assert.equal(rows.length, 1, JSON.stringify(rows));
	return rows[0].text;
}

describe("a ticket waiting for its test job shows as Pending (FOX-170)", () => {
	test("list: the running ticket's tag is Running, the one waiting for its test is Pending and keeps its Waiting for e2e tests line [FOX-170 AC1]", async () => {
		const p = (await page()).page;
		clearRunning();
		const run = running("FOX-170 AC1 runs");
		const wait = running("FOX-170 AC1 waits", {});
		await reloadTickets(p);
		await ticketRow(p, wait).waitFor();
		assert.equal((await rowTag(p, run))?.trim(), "Running");
		assert.equal((await rowTag(p, wait))?.trim(), "Pending");
		assert.match(
			(await ticketRow(p, wait).textContent()) ?? "",
			/Waiting for e2e tests \(NOVA offline\)/,
		);
	});

	test("detail: a ticket waiting for its test shows the tag Pending, not Running [FOX-170 AC2]", async () => {
		const p = (await page()).page;
		clearRunning();
		const wait = running("FOX-170 AC2 waits", {});
		await openTicket(p, wait);
		assert.equal((await detailTag(p))?.trim(), "Pending");
	});

	test("a waiting ticket whose test job ended (waitingTest.due) shows Running in list and detail [FOX-170 AC3]", async () => {
		const p = (await page()).page;
		clearRunning();
		const due = running("FOX-170 AC3 due", { due: true });
		await reloadTickets(p);
		await ticketRow(p, due).waitFor();
		assert.equal((await rowTag(p, due))?.trim(), "Running");
		await openTicket(p, due);
		assert.equal((await detailTag(p))?.trim(), "Running");
	});

	test("runner line: limit 1 with one running and two waiting says running 1/1 · 2 pending; with none pending only running N/M [FOX-170 AC4]", async () => {
		const p = (await page()).page;
		clearRunning();
		running("FOX-170 AC4 runs");
		const w1 = running("FOX-170 AC4 waits 1", {});
		const w2 = running("FOX-170 AC4 waits 2", {});
		await reloadTickets(p);
		await ticketRow(p, w2).waitFor();
		assert.match(await novaLine(p), /running 1\/1 · 2 pending/);

		for (const id of [w1, w2])
			tamperTicket(dbPath, id, (t) => {
				t.status = "cancelled";
				t.waitingTest = undefined;
			});
		await reloadTickets(p);
		// The line also names the temp repo's path (…-pending-…): look for the count only.
		const line = await waitFor(async () => {
			const l = await novaLine(p);
			return !/ · \d+ pending/.test(l) && l;
		}, "the runner line without a pending count");
		assert.match(line, /running 1\/1(?! · \d+ pending)/);
	});
});
