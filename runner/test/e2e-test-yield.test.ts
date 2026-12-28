/**
 * FOX-161 end to end: a ticket whose test job waits, past the hub's
 * `testYieldMs`, for runners that are all offline yields its slot
 * (`waitingTest` on the running ticket; the session's `ticket test` tells
 * it to end its turn); its runner polls `test.status` every `testWakeMs`
 * and, once the job ends (or is lost), resumes the same session with a
 * built-in message. World: `runner/test/fixtures/test-yield.ts` (sessions
 * on Rho, NOVA the only e2e runner, started only when a test wants it).
 */

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { controlSocket } from "../src/paths.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import { closeBrowser, openAdmin, pairInPage } from "./fixtures/browser.ts";
import { blockOn, runningOn, stopRunner } from "./fixtures/reassign.ts";
import {
	apiTicket,
	CONTINUE,
	suiteRuns,
	testUntilYield,
	waitingTestOf,
	wakeUps,
	YIELD_E2E,
	type YieldCli,
	type YieldWorld,
	yieldCli,
	yieldHubReboot,
	yieldReady,
	yieldRunner,
	yieldSession,
	yieldSetup,
	yieldTeardown,
	yieldWorld,
} from "./fixtures/test-yield.ts";
import {
	openTicket,
	reloadTickets,
	ticketDetail,
	ticketRow,
} from "./fixtures/tickets-ui.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

before(() => yieldSetup({ web: true }));
afterEach(yieldTeardown);
after(closeBrowser);

/** The CLI's yield answer: exit 0, the job id, a waitingTest telling the session to end its turn. */
function yielded(o: YieldCli) {
	assert.equal(o.code, 0, o.text);
	assert.ok(o.res, `JSON output: ${o.text}`);
	assert.equal(typeof o.res.job, "string", `the job id: ${o.text}`);
	assert.equal(typeof o.res.waitingTest, "string", `waitingTest: ${o.text}`);
	assert.match(
		String(o.res.waitingTest),
		/end (this|the|your) turn/i,
		`tells the session to end this turn: ${o.text}`,
	);
	assert.equal(o.res.pass, undefined, `no result yet: ${o.text}`);
	return String(o.res.job);
}

/** A ticket on Rho whose e2e job yielded (NOVA offline); returns its session and the job. */
async function yieldedTicket(w: YieldWorld, title: string) {
	const s = await yieldSession(w, "rho", title);
	const { out } = await testUntilYield(w, s);
	const job = yielded(out);
	return { ...s, job };
}

/** Waits for the session's one wake-up about `job`; returns its text. */
async function wokeWith(w: YieldWorld, sid: string, job: string) {
	const [m] = await waitFor(
		async () => {
			const got = await wakeUps(w, "rho", sid, job);
			return got.length ? got : undefined;
		},
		`the wake-up of ${sid} about ${job}`,
		30_000,
	);
	return m;
}

describe("a ticket yields its slot while its test job waits for offline runners (FOX-161)", () => {
	test("every e2e runner offline: ticket test e2e yields only after testYieldMs, the ticket stays running with waitingTest {job, kind, runners} and the CLI tells the session to end this turn [FOX-161 AC1]", async () => {
		const w = await yieldWorld(2500);
		await yieldRunner(w, "rho");
		const s = await yieldSession(w, "rho", "FOX-161 AC1");
		const { out, flaggedAfter } = await testUntilYield(w, s);
		const job = yielded(out);
		assert.ok(flaggedAfter !== undefined, "the ticket was flagged");
		assert.ok(
			flaggedAfter >= w.yieldMs - 50,
			`not flagged before testYieldMs: after ${flaggedAfter}ms`,
		);
		const t = w.tickets.get(s.id);
		assert.equal(t?.status, "running", "still running, no new status");
		const wt = waitingTestOf(w, s.id);
		assert.ok(wt, "waitingTest is set");
		assert.equal(wt.job, job);
		assert.equal(wt.kind, "e2e");
		assert.deepEqual(wt.runners, ["nova"], "waits for NOVA");
		assert.ok(wt.since, "since is set");
		const viaApi = await apiTicket(w, s.id);
		assert.equal(viaApi.waitingTest?.job, job, "GET /admin/api/tickets/:id");
	});

	test("ticket test wait JOB on a job still queued with every e2e runner offline: yields once testYieldMs passes [FOX-161 AC1]", async () => {
		const w = await yieldWorld(2000);
		await yieldRunner(w, "rho", { testWaitMs: 300 });
		const s = await yieldSession(w, "rho", "FOX-161 AC1 wait");
		const first = await yieldCli(s.env, YIELD_E2E);
		assert.equal(first.code, 0, first.text);
		const job = String(first.res?.job);
		assert.equal(
			first.res?.waitingTest,
			undefined,
			`no yield yet: ${first.text}`,
		);
		assert.equal(waitingTestOf(w, s.id), undefined, "not flagged yet");
		const { out } = await testUntilYield(w, s, ["test", "wait", job]);
		assert.equal(yielded(out), job, "the same job");
		assert.equal(waitingTestOf(w, s.id)?.job, job);
	});

	test("NOVA online but its test slot full: the queued job waits past testYieldMs without a yield and its result comes back as before [FOX-161 AC2]", async () => {
		const w = await yieldWorld(500);
		w.relay.setLimits({ nova: 1, rho: 2 });
		await yieldRunner(w, "rho");
		await yieldRunner(w, "nova");
		const x = await yieldSession(w, "rho", "FOX-161 AC2 slow");
		const y = await yieldSession(w, "rho", "FOX-161 AC2 queued");
		await writeFile(join(x.wt, "slow.txt"), "4\n");
		const slow = yieldCli(x.env, YIELD_E2E);
		await waitFor(
			async () => (await suiteRuns(w)).some((r) => r.ev === "start"),
			"the slow job runs on NOVA",
		);
		const { out, flaggedAfter, tookMs } = await testUntilYield(w, y);
		assert.ok(tookMs > w.yieldMs, `waited past testYieldMs (${tookMs}ms)`);
		assert.equal(flaggedAfter, undefined, "never flagged");
		assert.equal(out.code, 0, out.text);
		assert.equal(typeof out.res?.pass, "number", `a finished run: ${out.text}`);
		assert.equal(out.res?.waitingTest, undefined, out.text);
		assert.equal((await slow).code, 0);
	});

	test("NOVA offline when the job is queued but online before testYieldMs: no yield, the result comes back [FOX-161 AC2]", async () => {
		const w = await yieldWorld(5000);
		await yieldRunner(w, "rho");
		const s = await yieldSession(w, "rho", "FOX-161 AC2 late");
		const t0 = performance.now();
		const run = testUntilYield(w, s);
		await sleep(500);
		await yieldRunner(w, "nova");
		assert.ok(
			performance.now() - t0 < w.yieldMs - 500,
			"NOVA came online well before testYieldMs",
		);
		const { out, flaggedAfter } = await run;
		assert.equal(flaggedAfter, undefined, "never flagged");
		assert.equal(out.code, 0, out.text);
		assert.equal(typeof out.res?.pass, "number", `a finished run: ${out.text}`);
	});

	test("Rho's ticket limit 1, its only ticket waiting for tests: a ready ticket starts on Rho [FOX-161 AC3]", async () => {
		const w = await yieldWorld(500);
		await yieldRunner(w, "rho");
		const s = await yieldSession(w, "rho", "FOX-161 AC3 first");
		const other = await yieldReady(w, "FOX-161 AC3 other");
		await sleep(500);
		assert.equal(
			w.tickets.get(other)?.status,
			"ready",
			"Rho is full before the yield",
		);
		await testUntilYield(w, s);
		assert.ok(waitingTestOf(w, s.id), "the first ticket waits for tests");
		await runningOn(w, other, "rho");
		assert.equal(
			w.tickets.get(s.id)?.status,
			"running",
			"the first still runs",
		);
	});

	test("the job passes on NOVA: Rho resumes the same session by itself with one built-in message naming the job, passed and Continue where you left off; waitingTest is gone [FOX-161 AC4]", async () => {
		const w = await yieldWorld(500);
		await yieldRunner(w, "rho");
		const a = await yieldedTicket(w, "FOX-161 AC4 pass");
		assert.deepEqual(
			await wakeUps(w, "rho", a.sid, a.job),
			[],
			"not woken yet",
		);
		await yieldRunner(w, "nova");
		const m = await wokeWith(w, a.sid, a.job);
		assert.match(m, /passed/i, m);
		assert.ok(m.includes(CONTINUE), m);
		await waitFor(() => !waitingTestOf(w, a.id), "waitingTest gone");
		assert.equal(w.tickets.get(a.id)?.status, "running");
		await sleep(800);
		assert.equal(
			(await wakeUps(w, "rho", a.sid, a.job)).length,
			1,
			"one message, sent once",
		);
	});

	test("the job fails on NOVA: the wake-up names the job, failed and Continue where you left off [FOX-161 AC4]", async () => {
		const w = await yieldWorld(500);
		await yieldRunner(w, "rho");
		const s = await yieldSession(w, "rho", "FOX-161 AC4 fail");
		await writeFile(join(s.wt, "fail.txt"), "1\n");
		const { out } = await testUntilYield(w, s);
		const job = yielded(out);
		await yieldRunner(w, "nova");
		const m = await wokeWith(w, s.sid, job);
		assert.match(m, /failed/i, m);
		assert.ok(m.includes(CONTINUE), m);
		await waitFor(() => !waitingTestOf(w, s.id), "waitingTest gone");
	});

	test("the job cannot run (e2e turned off on NOVA's card): the wake-up names the job, the error and Continue where you left off [FOX-161 AC4]", async () => {
		const w = await yieldWorld(500);
		await yieldRunner(w, "rho");
		const a = await yieldedTicket(w, "FOX-161 AC4 error");
		w.relay.setCaps("nova", { "test-e2e": false });
		const m = await wokeWith(w, a.sid, a.job);
		assert.match(m, /no runner/i, `the error: ${m}`);
		assert.ok(m.includes(CONTINUE), m);
		await waitFor(() => !waitingTestOf(w, a.id), "waitingTest gone");
	});

	test("the job ends while Rho's slot is taken: nothing is resumed until the slot frees, then the waiting ticket goes before another ready one [FOX-161 AC5]", async () => {
		const w = await yieldWorld(500);
		await yieldRunner(w, "rho");
		const a = await yieldedTicket(w, "FOX-161 AC5 waiting");
		const b = await yieldReady(w, "FOX-161 AC5 filler");
		const bSid = await runningOn(w, b, "rho");
		await yieldRunner(w, "nova");
		await waitFor(
			() => w.tickets.get(a.id)?.tests.e2e,
			"the job's run recorded",
		);
		const c = await yieldReady(w, "FOX-161 AC5 next");
		await sleep(1000);
		assert.deepEqual(
			await wakeUps(w, "rho", a.sid, a.job),
			[],
			"not resumed while Rho is full",
		);
		assert.equal(w.tickets.get(c)?.status, "ready");
		blockOn(w, b, bSid);
		const m = await wokeWith(w, a.sid, a.job);
		assert.ok(m.includes(CONTINUE), m);
		assert.equal(
			w.tickets.get(c)?.status,
			"ready",
			"the ready one did not go first",
		);
		await waitFor(() => !waitingTestOf(w, a.id), "waitingTest gone");
		await sleep(800);
		assert.equal(
			w.tickets.get(c)?.status,
			"ready",
			"the resumed ticket holds Rho's one slot",
		);
	});

	test("the 工單 tab: the list row and the detail of a ticket waiting for tests say Waiting for e2e tests and NOVA [FOX-161 AC6]", async () => {
		const w = await yieldWorld(500);
		await yieldRunner(w, "rho");
		const a = await yieldedTicket(w, "FOX-161 AC6");
		const { page } = await openAdmin(w.http, ownerHeaders);
		await pairInPage(
			page,
			controlSocket(w.paths.rho),
			"Playwright FOX-161",
			"rho",
		);
		await page.locator("nav.tabs").waitFor({ state: "visible" });
		await reloadTickets(page);
		const row = ticketRow(page, a.id);
		await row.waitFor();
		await waitFor(
			async () => /Waiting for e2e tests/.test((await row.textContent()) ?? ""),
			"the row says Waiting for e2e tests",
		);
		assert.match((await row.textContent()) ?? "", /NOVA/);
		await openTicket(page, a.id);
		const detail = ticketDetail(page);
		await waitFor(
			async () =>
				/Waiting for e2e tests[\s\S]*NOVA/.test(
					(await detail.textContent()) ?? "",
				),
			"the detail says Waiting for e2e tests (NOVA …)",
		);
	});

	test("Rho restarts while its ticket waits for tests: the restarted Rho still wakes the session when the job ends [FOX-161 AC7]", async () => {
		const w = await yieldWorld(500);
		await yieldRunner(w, "rho");
		const a = await yieldedTicket(w, "FOX-161 AC7");
		await stopRunner(w, "rho");
		await yieldRunner(w, "rho");
		await yieldRunner(w, "nova");
		const m = await wokeWith(w, a.sid, a.job);
		assert.ok(m.includes(CONTINUE), m);
		await waitFor(() => !waitingTestOf(w, a.id), "waitingTest gone");
	});

	test("the hub restarts and forgets the job: Rho wakes the session saying the job was lost and to run ticket test again [FOX-161 AC8]", async () => {
		const w = await yieldWorld(500);
		await yieldRunner(w, "rho");
		const a = await yieldedTicket(w, "FOX-161 AC8");
		await yieldHubReboot(w);
		const [m] = await waitFor(
			async () => {
				const got = (await wakeUps(w, "rho", a.sid, "is lost")).filter(Boolean);
				return got.length ? got : undefined;
			},
			"the lost-job wake-up",
			30_000,
		);
		assert.match(m, /ticket test/, m);
		await waitFor(() => !waitingTestOf(w, a.id), "waitingTest gone");
	});

	test("NOVA offline, a Rho ticket sends e2e: Rho yields, starts another ticket, NOVA comes up and runs it; the first ticket waits for the slot, then continues [FOX-161 AC9]", async () => {
		const w = await yieldWorld(500);
		await yieldRunner(w, "rho");
		const a = await yieldedTicket(w, "FOX-161 AC9 first");
		const b = await yieldReady(w, "FOX-161 AC9 second");
		const bSid = await runningOn(w, b, "rho");
		await yieldRunner(w, "nova");
		await waitFor(() => w.tickets.get(a.id)?.tests.e2e, "the job ran");
		const ran = await suiteRuns(w);
		assert.ok(
			ran.length > 0 &&
				ran.every((r) => r.pwd.startsWith(w.paths.nova.stateDir)),
			`ran on NOVA: ${JSON.stringify(ran)}`,
		);
		assert.equal(w.tickets.get(a.id)?.tests.e2e?.ok, true);
		await sleep(800);
		assert.deepEqual(
			await wakeUps(w, "rho", a.sid, a.job),
			[],
			"waits for the slot",
		);
		blockOn(w, b, bSid);
		const m = await wokeWith(w, a.sid, a.job);
		assert.match(m, /passed/i, m);
		assert.ok(m.includes(CONTINUE), m);
		await waitFor(() => !waitingTestOf(w, a.id), "waitingTest gone");
		assert.equal(w.tickets.get(a.id)?.status, "running");
	});
});
