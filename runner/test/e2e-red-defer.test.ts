/**
 * FOX-179 end to end: a feature ticket's RED e2e run (`ticket test e2e
 * --red`) does not yield its slot while every e2e runner is offline: the
 * job stays queued (`ticket.redTest {job, commit, since}`), the CLI answers
 * `{job, commit, deferred}` and the session goes on to GREEN. The later
 * ordinary run yields as FOX-161 with `waitingTest.red` = the RED job, and
 * the one wake-up carries both jobs' results. Bug tickets keep FOX-161's
 * flow. The build phase documents say what the session does with a RED
 * snapshot that already passes. World: `runner/test/fixtures/test-yield.ts`
 * (sessions on Rho, NOVA the only e2e runner, started only when wanted).
 */

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import { phaseDocsOf } from "./fixtures/phase-docs.ts";
import { sessionInitLine } from "./fixtures/reassign.ts";
import {
	apiTicket,
	jobCommit,
	testUntilYield,
	type WaitingTest,
	waitingTestOf,
	wakeUps,
	YIELD_E2E,
	type YieldCli,
	type YieldWorld,
	yieldCli,
	yieldReady,
	yieldRunner,
	yieldSession,
	yieldSetup,
	yieldTeardown,
	yieldWorld,
} from "./fixtures/test-yield.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

before(() => yieldSetup());
afterEach(yieldTeardown);

const RED = [...YIELD_E2E, "--red"];

/** What FOX-179 adds to a running ticket. */
interface RedTest {
	job: string;
	commit: string;
	since: unknown;
}
type Fox179Ticket = {
	status?: string;
	redTest?: RedTest;
	waitingTest?: WaitingTest & { red?: string };
};
const ticketOf = async (w: YieldWorld, id: number) =>
	(await apiTicket(w, id)) as unknown as Fox179Ticket;

/** The CLI's deferred answer: exit 0, job and commit, a deferred text sending the session on to GREEN, no yield. */
function deferredAnswer(o: YieldCli) {
	assert.equal(o.code, 0, o.text);
	assert.ok(o.res, `JSON output: ${o.text}`);
	assert.equal(typeof o.res.job, "string", `the job id: ${o.text}`);
	assert.equal(typeof o.res.commit, "string", `the commit: ${o.text}`);
	assert.equal(typeof o.res.deferred, "string", `deferred: ${o.text}`);
	assert.match(String(o.res.deferred), /GREEN/, `on to GREEN: ${o.text}`);
	assert.equal(o.res.waitingTest, undefined, `no yield: ${o.text}`);
	assert.equal(o.res.pass, undefined, `no result yet: ${o.text}`);
	return { job: String(o.res.job), commit: String(o.res.commit) };
}

/** The CLI's FOX-161 yield answer; returns the job. */
function yieldedAnswer(o: YieldCli) {
	assert.equal(o.code, 0, o.text);
	assert.ok(o.res, `JSON output: ${o.text}`);
	assert.equal(typeof o.res.job, "string", `the job id: ${o.text}`);
	assert.equal(typeof o.res.waitingTest, "string", `waitingTest: ${o.text}`);
	assert.equal(o.res.deferred, undefined, `not deferred: ${o.text}`);
	return String(o.res.job);
}

/** A feature ticket on Rho whose RED run was deferred (NOVA offline): its session, the RED job and its commit. */
async function deferredTicket(
	w: YieldWorld,
	title: string,
	prepare?: (wt: string) => Promise<void>,
) {
	const s = await yieldSession(w, "rho", title);
	await prepare?.(s.wt);
	const { out, flaggedAfter, tookMs } = await testUntilYield(w, s, RED);
	const red = deferredAnswer(out);
	return { ...s, red, flaggedAfter, tookMs };
}

/** The text of a session's phase skill `name` (from its --plugin-dir). */
async function phaseSkill(w: YieldWorld, sid: string, name: string) {
	const { argv } = await sessionInitLine(w, "rho", sid);
	const skill = phaseDocsOf(argv, "").skills.find((s) => s.name === name);
	assert.ok(skill, `skill ${name} in the session's plugin`);
	return skill.text;
}

/** The lines (bullets) of `text` that name `token`. */
const linesWith = (text: string, token: string) =>
	text.split("\n").filter((l) => l.includes(token));

describe("a feature ticket's RED e2e run does not wait for offline runners (FOX-179)", () => {
	test("every e2e runner offline: ticket test e2e --red answers {job, commit, deferred} once the job is yieldable, the ticket keeps its slot without waitingTest and the hub records redTest {job, commit, since} with the job still queued [FOX-179 AC1]", async () => {
		const w = await yieldWorld(1500);
		await yieldRunner(w, "rho");
		const a = await deferredTicket(w, "FOX-179 AC1");
		const other = await yieldReady(w, "FOX-179 AC1 other");
		assert.ok(
			a.tookMs >= w.yieldMs - 50,
			`answered only once yieldable: after ${a.tookMs}ms`,
		);
		assert.equal(a.flaggedAfter, undefined, "never flagged waitingTest");
		assert.equal(
			a.red.commit,
			jobCommit(w, a.red.job),
			"commit = the job's snapshot",
		);
		const t = await ticketOf(w, a.id);
		assert.equal(t.status, "running");
		assert.equal(t.waitingTest, undefined, "no waitingTest");
		assert.ok(t.redTest, "redTest recorded");
		assert.equal(t.redTest.job, a.red.job);
		assert.equal(t.redTest.commit, a.red.commit);
		assert.ok(t.redTest.since, "since is set");
		await sleep(800);
		assert.equal(
			w.tickets.get(other)?.status,
			"ready",
			"the ticket still holds Rho's one slot",
		);
		await yieldRunner(w, "nova");
		await waitFor(
			() => w.tickets.get(a.id)?.tests.e2e,
			"the queued RED job runs once NOVA is online",
			20_000,
		);
	});

	test("the same session's later ordinary ticket test e2e, the runner still offline, yields as FOX-161 with waitingTest {job, kind, runners, since, red} [FOX-179 AC2]", async () => {
		const w = await yieldWorld(1000);
		await yieldRunner(w, "rho");
		const a = await deferredTicket(w, "FOX-179 AC2");
		await writeFile(join(a.wt, "a.txt"), "the implementation\n");
		const { out } = await testUntilYield(w, a);
		const job = yieldedAnswer(out);
		assert.notEqual(job, a.red.job, "a new job");
		const wt = waitingTestOf(w, a.id) as
			| (WaitingTest & { red?: string })
			| undefined;
		assert.ok(wt, "waitingTest is set");
		assert.equal(wt.job, job);
		assert.equal(wt.kind, "e2e");
		assert.deepEqual(wt.runners, ["nova"]);
		assert.ok(wt.since, "since is set");
		assert.equal(wt.red, a.red.job, "the RED job is waited for too");
		assert.equal(
			(await ticketOf(w, a.id)).waitingTest?.red,
			a.red.job,
			"GET /admin/api/tickets/:id",
		);
	});

	test("NOVA comes online and runs both jobs: one wake-up, after both ended, with each job's id, full snapshot commit and passed / failed; waitingTest and redTest gone [FOX-179 AC3]", async () => {
		const w = await yieldWorld(1000);
		await yieldRunner(w, "rho");
		// RED fails (no implementation yet); the ordinary run passes.
		const a = await deferredTicket(w, "FOX-179 AC3", (wt) =>
			writeFile(join(wt, "fail.txt"), "1\n"),
		);
		await writeFile(join(a.wt, "fail.txt"), "0\n");
		const { out } = await testUntilYield(w, a);
		const job = yieldedAnswer(out);
		const commit = jobCommit(w, job);
		assert.notEqual(commit, a.red.commit, "two snapshots");
		await yieldRunner(w, "nova");
		const [m] = await waitFor(
			async () => {
				const got = await wakeUps(w, "rho", a.sid, job);
				return got.length ? got : undefined;
			},
			"the wake-up",
			30_000,
		);
		for (const s of [a.red.job, a.red.commit, job, commit])
			assert.ok(m.includes(s), `names ${s}: ${m}`);
		// Each job's part of the message: from its id to the other's (or the end).
		const ri = m.indexOf(a.red.job);
		const ji = m.indexOf(job);
		const part = (from: number, to: number) =>
			m.slice(from, to > from ? to : undefined);
		assert.match(part(ri, ji), /failed/i, `RED failed: ${m}`);
		assert.doesNotMatch(part(ri, ji), /passed/i, `RED failed: ${m}`);
		assert.match(part(ji, ri), /passed/i, `the run passed: ${m}`);
		assert.doesNotMatch(part(ji, ri), /failed/i, `the run passed: ${m}`);
		await waitFor(async () => {
			const t = await ticketOf(w, a.id);
			return !t.waitingTest && !t.redTest;
		}, "waitingTest and redTest gone");
		await sleep(800);
		assert.equal(
			(await wakeUps(w, "rho", a.sid, a.red.job)).length,
			1,
			"one wake-up, sent once",
		);
	});

	test("an e2e runner online: ticket test e2e --red waits and returns the result as today, no deferred, no redTest [FOX-179 AC6]", async () => {
		const w = await yieldWorld(500);
		await yieldRunner(w, "rho");
		await yieldRunner(w, "nova");
		const s = await yieldSession(w, "rho", "FOX-179 AC6");
		const out = await yieldCli(s.env, RED, 20_000);
		assert.equal(out.code, 0, out.text);
		assert.equal(typeof out.res?.pass, "number", `a finished run: ${out.text}`);
		assert.equal(out.res?.deferred, undefined, out.text);
		assert.equal(out.res?.waitingTest, undefined, out.text);
		assert.equal((await ticketOf(w, s.id)).redTest, undefined, "no redTest");
	});

	test("a bug ticket, every e2e runner offline: ticket test e2e --red yields as FOX-161, no deferred [FOX-179 AC7]", async () => {
		const w = await yieldWorld(1000);
		await yieldRunner(w, "rho");
		const s = await yieldSession(w, "rho", "FOX-179 AC7", { kind: "bug" });
		const { out } = await testUntilYield(w, s, RED);
		const job = yieldedAnswer(out);
		assert.equal(waitingTestOf(w, s.id)?.job, job, "waitingTest is set");
		assert.equal((await ticketOf(w, s.id)).redTest, undefined, "no redTest");
	});
});

describe("the build phase documents on the RED run (FOX-179)", () => {
	test("a feature ticket's build document: RED runs ticket test e2e --red; a criterion whose test already passes on the RED snapshot gets a ticket decision [FOX-179 AC4] [FOX-179 AC6]", async () => {
		const w = await yieldWorld(500);
		await yieldRunner(w, "rho");
		const s = await yieldSession(w, "rho", "FOX-179 AC4 doc");
		const text = await phaseSkill(w, s.sid, "build");
		assert.ok(text.includes("ticket test e2e --red"), text);
		assert.ok(
			linesWith(text, "RED snapshot").some((l) =>
				l.includes("ticket decision"),
			),
			`a RED snapshot rule naming ticket decision: ${text}`,
		);
	});

	test("a feature ticket's build document: every criterion already passing on the RED snapshot means a ticket blocker, no hand-in [FOX-179 AC5] [FOX-179 AC6]", async () => {
		const w = await yieldWorld(500);
		await yieldRunner(w, "rho");
		const s = await yieldSession(w, "rho", "FOX-179 AC5 doc");
		const text = await phaseSkill(w, s.sid, "build");
		assert.ok(
			linesWith(text, "RED snapshot").some((l) => l.includes("ticket blocker")),
			`a RED snapshot rule naming ticket blocker: ${text}`,
		);
	});

	test("a bug ticket's build document has no --red, a feature ticket's has it [FOX-179 AC7]", async () => {
		const w = await yieldWorld(500);
		await yieldRunner(w, "rho");
		w.relay.setLimits({ nova: 1, rho: 2 });
		const f = await yieldSession(w, "rho", "FOX-179 AC7 feature doc");
		const b = await yieldSession(w, "rho", "FOX-179 AC7 bug doc", {
			kind: "bug",
		});
		const bug = await phaseSkill(w, b.sid, "build");
		assert.ok(!bug.includes("--red"), `no --red for bugs: ${bug}`);
		const feature = await phaseSkill(w, f.sid, "build");
		assert.ok(feature.includes("ticket test e2e --red"), feature);
	});
});
