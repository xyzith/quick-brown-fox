/**
 * FOX-298: a runner reports every ticket's cost again when it connects. Only
 * a cost or usage that changed is news to an open page. Each test its own hub
 * and runner, with ended ticket sessions whose logs say what they cost
 * (`fixtures/ticket-loads.ts`), and a paired page in headless Chromium.
 */
import assert from "node:assert/strict";
import { appendFile } from "node:fs/promises";
import { after, afterEach, before, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import { repoRunner, repoSetup, repoTeardown } from "./fixtures/repo-world.ts";
import {
	costOf,
	costReports,
	LoadsPage,
	loadsWorld,
	ranTicket,
	reconnect,
	resultLine,
} from "./fixtures/ticket-loads.ts";
import { detailSub } from "./fixtures/tickets-ui.ts";

const OPTS = { timeout: 120_000 };

before(() => repoSetup("fox-e2e-cost-notices-", { web: true }));
afterEach(repoTeardown);
after(() => closeBrowser());

test(
	"[FOX-298 AC1] a runner that connects again and reports unchanged costs makes no page load the ticket list",
	OPTS,
	async (t) => {
		const w = await loadsWorld();
		const ran = [];
		for (let i = 1; i <= 8; i++)
			ran.push(await ranTicket(w, `Ticket number ${i}`, i / 4));
		const ids = ran.map((r) => r.id);
		const reports = costReports(w);
		await repoRunner(w);
		await reports.all(ids);
		const stored = () => ids.map((id) => costOf(w, id));
		const was = stored();
		assert.deepEqual(
			was.map((x) => x.costUsd),
			ran.map((r) => r.usd),
			"the costs are stored",
		);
		assert.ok(was.every((x) => x.usage?.nova?.sessions.length === 1));

		const p = await LoadsPage.open(w, ids[0]);
		await p.caughtUp(w);
		const before = { notices: p.notices.length, loads: p.listLoads };
		assert.ok(before.loads > 0, "the page's list loads are seen");
		const reported = reports.count;
		await reconnect(w);
		const again = await reports.all(ids, reported);
		await p.caughtUp(w);

		assert.deepEqual(stored(), was, "nothing changed");
		const got = {
			reports: again.length,
			notices: p.notices.slice(before.notices),
			listLoads: p.listLoads - before.loads,
		};
		t.diagnostic(JSON.stringify(got));
		assert.deepEqual(
			{ notices: got.notices, listLoads: got.listLoads },
			{ notices: [], listLoads: 0 },
			`${got.reports} unchanged costs were reported again`,
		);
		await p.notReloaded();
	},
);

test(
	"[FOX-298 AC2] a changed cost, or usage alone, shows on the open page without a reload",
	OPTS,
	async () => {
		const w = await loadsWorld();
		const { id, log } = await ranTicket(w, "Costs more later", 1.25);
		const reports = costReports(w);
		const runner = await repoRunner(w);
		await reports.all([id]);
		const p = await LoadsPage.open(w, id);
		const sub = detailSub(p.page);
		const says = (text: string) =>
			sub.filter({ hasText: text }).waitFor({ timeout: 10_000 });
		const turn = (usd: number, cacheRead: number) =>
			appendFile(log, `${JSON.stringify(resultLine(usd, cacheRead))}\n`);
		await says("cost $1.25");

		// While the runner is connected.
		await turn(2.5, 5000);
		runner.reports.reportCost(id, "runner");
		await says("cost $2.50");
		// While it was away: told when it connects again.
		await reconnect(w, () => turn(3.75, 5000));
		await says("cost $3.75");
		// Only the tokens: 98900 of 100000 read from the cache.
		const { costUsd } = costOf(w, id);
		await reconnect(w, () => turn(3.75, 98_900));
		await says("hit 98.9%");
		assert.equal(costOf(w, id).costUsd, costUsd);
		await p.notReloaded();
	},
);
