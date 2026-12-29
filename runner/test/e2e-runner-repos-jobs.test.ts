/**
 * FOX-149 for the runs that are not tickets: FOX-122's test jobs and
 * FOX-70's daily test. A runner that does not handle a repo gets no test
 * job of it (even with test-unit / test-e2e on): the job goes to one that
 * does, or waits in the queue for a free slot there. The daily test on a
 * runner skips a repo it does not handle: nothing runs, and the repo's
 * record says the runner does not handle it, not a failure.
 *
 * World: fixtures/repo-runners.ts (NOVA and Rho, repos fox and
 * `win-app`, a made-up stand-in for the spec's Windows-only repo).
 * Shapes this file assumes (FOX-149 leaves them open):
 * - `PUT /admin/api/runners/:id/settings {repos: {<repo>: bool}}` (`rrSetRepos`);
 * - the skipped repo's daily record (`GET /admin/api/daily` records)
 *   carries the text 「does not handle this repo」 (anywhere in it), and
 *   the Daily tests tab shows it in that repo's row, which is not
 *   `.failed`.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import type { RunnerId } from "@fox/shared";
import { closeBrowser } from "./fixtures/browser.ts";
import type { FinishWorld } from "./fixtures/finish-world.ts";
import { runningOn, sessionInitLine, worktreeOf } from "./fixtures/reassign.ts";
import {
	type RrWorld,
	rrApi,
	rrPage,
	rrRanOn,
	rrReady,
	rrRunner,
	rrRuns,
	rrSetRepos,
	rrSetup,
	rrTab,
	rrTeardown,
	rrWorld,
} from "./fixtures/repo-runners.ts";
import { runnerCli, sleep, waitFor } from "./fixtures/util.ts";

const WIN = "win-app";
const WAIT_MS = 60_000;

before(async () => {
	await rrSetup("fox-e2e-runner-repos-jobs-", { web: true });
});
afterEach(rrTeardown);
after(async () => {
	await closeBrowser();
});

const fw = (w: RrWorld) => w as unknown as FinishWorld;

/** A win-app ticket's session on `role`: its env and worktree. */
async function winSession(w: RrWorld, role: RunnerId, title: string) {
	const id = await rrReady(w, title, WIN);
	const sid = await runningOn(fw(w), id, role);
	const env = (await sessionInitLine(fw(w), role, sid)).foxEnv;
	const wt = worktreeOf(fw(w), role, sid);
	await waitFor(() => existsSync(join(wt, "a.txt")), `worktree of ${sid}`);
	return { id, sid, env, wt };
}

/** `ticket test unit` as the session runs it. */
async function testUnit(env: Record<string, string>) {
	const r = await runnerCli(env, ["ticket", "test", "unit"]);
	let res: Record<string, unknown> | undefined;
	try {
		res = JSON.parse(r.stdout) as Record<string, unknown>;
	} catch {}
	return { code: r.code, text: `${r.stdout}\n${r.stderr}`, res };
}

/** HH:MM of a moment, in local time (the hub's). */
const hhmm = (ms: number) => {
	const d = new Date(ms);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

describe("test jobs and the daily test skip a runner without the repo (FOX-149)", () => {
	test("Rho without win-app, test-unit and test-e2e on, first in the order: a win-app ticket's ticket test unit runs on NOVA, not on the Rho [FOX-149 AC5]", async () => {
		const w = await rrWorld({ order: ["rho", "nova"] });
		assert.deepEqual(await rrSetRepos(w, "rho", { [WIN]: false }), [WIN]);
		w.relay.setLimits({ nova: 1, rho: 1 });
		await rrRunner(w, "nova", { testWaitMs: WAIT_MS });
		const s = await winSession(w, "nova", "FOX-149 AC5");
		// The Rho comes up only now, so the session is NOVA's whatever the scheduler does.
		await rrRunner(w, "rho", { testWaitMs: WAIT_MS });
		const out = await testUnit(s.env);
		assert.equal(out.code, 0, out.text);
		assert.match(String(out.res?.ranOn), /^nova$/i, `ran on NOVA: ${out.text}`);
		const runs = await rrRuns(w);
		assert.ok(runs.length > 0, "the suite ran");
		for (const r of runs)
			assert.equal(rrRanOn(w, r), "nova", `on NOVA: ${JSON.stringify(r)}`);
	});

	test("Rho without win-app, NOVA's one test slot taken: a second win-app job waits in the queue (not on the Rho) and runs on NOVA after the first [FOX-149 AC5]", async () => {
		const w = await rrWorld({ order: ["rho", "nova"] });
		assert.deepEqual(await rrSetRepos(w, "rho", { [WIN]: false }), [WIN]);
		w.relay.setLimits({ nova: 2, rho: 1 });
		await rrRunner(w, "nova", { testWaitMs: WAIT_MS });
		const a = await winSession(w, "nova", "FOX-149 AC5 first");
		const b = await winSession(w, "nova", "FOX-149 AC5 second");
		await rrRunner(w, "rho", { testWaitMs: WAIT_MS });
		await writeFile(join(a.wt, "slow.txt"), "3\n");
		const first = testUnit(a.env);
		await waitFor(
			async () => (await rrRuns(w)).some((r) => r.ev === "start"),
			"the first job started",
		);
		const second = testUnit(b.env);
		await sleep(1500);
		const mid = await rrRuns(w);
		assert.equal(
			mid.filter((r) => r.ev === "start").length,
			1,
			`the second job waits: ${JSON.stringify(mid)}`,
		);
		const outs = await Promise.all([first, second]);
		for (const o of outs) {
			assert.equal(o.code, 0, o.text);
			assert.match(String(o.res?.ranOn), /^nova$/i, o.text);
		}
		const runs = await rrRuns(w);
		assert.equal(runs.length, 4, JSON.stringify(runs));
		for (const r of runs) assert.equal(rrRanOn(w, r), "nova");
	});

	test("daily test on the Rho, which does not handle win-app: only fox runs there; win-app's record says the Rho does not handle it and is not a failure [FOX-149 AC6]", async () => {
		const w = await rrWorld();
		assert.deepEqual(await rrSetRepos(w, "rho", { [WIN]: false }), [WIN]);
		await rrRunner(w, "nova");
		await rrRunner(w, "rho");
		const at = Math.ceil((Date.now() + w.skew) / 60_000) * 60_000 + 60_000;
		const set = await rrApi(w, "PUT", "/daily", {
			runner: "rho",
			time: hhmm(at),
		});
		assert.equal(set.status, 200, set.text);
		w.skew += at - (Date.now() + w.skew) + 2000;
		await waitFor(
			() => ["fox", WIN].every((r) => w.daily.list().some((x) => x.repo === r)),
			"a record for each repo",
			30_000,
		);
		const runs = await rrRuns(w);
		assert.ok(
			runs.some((r) => r.repo === "fox"),
			"fox ran",
		);
		for (const r of runs) {
			assert.equal(r.repo, "fox", `only fox ran: ${JSON.stringify(r)}`);
			assert.equal(rrRanOn(w, r), "rho");
		}
		const win = w.daily.list().find((x) => x.repo === WIN);
		assert.equal(win?.runner, "rho");
		assert.match(
			JSON.stringify(win),
			/does not handle this repo/i,
			"marked not handled",
		);
		const { page } = await rrPage(w);
		await rrTab(page, "Daily tests");
		const row = page
			.locator("fox-daily .daily-row")
			.filter({ hasText: /does not handle this repo/i });
		await row.waitFor({ timeout: 10_000 });
		assert.equal(await row.count(), 1);
		assert.doesNotMatch(
			(await row.getAttribute("class")) ?? "",
			/\bfailed\b/,
			"not shown as a failure",
		);
	});
});
