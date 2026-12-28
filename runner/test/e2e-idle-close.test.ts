/**
 * FOX-173 end to end: a ticket session the runner will wake by itself (an
 * FOX-161 「等待測試」, or a FOX-120 quota auto-resume) has its claude
 * process closed once its turn ends (stdin ended; session exited, worktree
 * and transcript kept); the wake-up, the quota resume or an owner's
 * message resumes the same session id in a new claude process, in the same
 * transcript. World: `runner/test/fixtures/test-yield.ts` (sessions on Rho,
 * NOVA the only e2e runner, started only when a test wants it); helpers in
 * `runner/test/fixtures/idle-close.ts`. Rho gets its own claude config dir,
 * so fake claude writes each session's transcript there.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import type { DeviceClient } from "../src/devtools/device.ts";
import { RESUME_TEXT } from "../src/quota.ts";
import { processAlive } from "./fixtures/cancel-cleanup.ts";
import {
	type ClaudeInit,
	claudeConfigOf,
	claudeInits,
	sessionListed,
	transcriptOf,
} from "./fixtures/idle-close.ts";
import { sessionIdle, sessionOut } from "./fixtures/reassign.ts";
import {
	CONTINUE,
	echoesOf,
	testUntilYield,
	waitingTestOf,
	wakeUps,
	type YieldWorld,
	yieldDevice,
	yieldRunner,
	yieldSession,
	yieldSetup,
	yieldTeardown,
	yieldWorld,
} from "./fixtures/test-yield.ts";
import { waitFor } from "./fixtures/util.ts";

before(() => yieldSetup());
afterEach(yieldTeardown);

/** Rho with its own claude config dir (transcripts) and a quick quota look; its device. */
async function rhoWithDevice(w: YieldWorld) {
	const claudeDir = await claudeConfigOf(w, "rho");
	await yieldRunner(w, "rho", {
		claudeConfigDir: claudeDir,
		quotaRerunMs: 200,
	});
	const d = await yieldDevice(w, "rho");
	return { claudeDir, d };
}

/** The session's newest claude (its last init line). */
async function lastInit(w: YieldWorld, sid: string): Promise<ClaudeInit> {
	const inits = await claudeInits(w, "rho", sid);
	const last = inits.at(-1);
	assert.ok(last, `an init line in ${sid}`);
	return last;
}

/**
 * The session's claude `pid` ends after its turn and the session is
 * exited (no claude attached); its worktree, out.jsonl and transcript stay.
 */
async function closedAfterTurn(
	w: YieldWorld,
	d: DeviceClient,
	s: { sid: string; wt: string },
	pid: number,
	claudeDir: string,
) {
	await waitFor(
		() => !processAlive(pid),
		`the claude process ${pid} of ${s.sid} ended after its turn`,
		15_000,
	);
	const listed = await waitFor(async () => {
		const x = await sessionListed(d, "rho", s.sid);
		return x && !x.running ? x : undefined;
	}, `${s.sid} listed with no claude attached (exited)`);
	assert.equal(listed.busy, false);
	assert.equal(listed.worktree?.removed, false, "worktree not removed");
	assert.ok(existsSync(join(s.wt, "a.txt")), "the worktree is still there");
	assert.ok((await sessionOut(w, "rho", s.sid)).length > 0, "out.jsonl kept");
	const tr = await transcriptOf(claudeDir, s.sid);
	assert.ok(tr, "the transcript is still there");
	return tr;
}

/** A new claude for the same session id, resumed, other than `pid`. */
async function resumedAfter(w: YieldWorld, sid: string, pid: number) {
	const init = await waitFor(async () => {
		const i = (await claudeInits(w, "rho", sid)).at(-1);
		return i && i.pid !== pid ? i : undefined;
	}, `a new claude for ${sid}`);
	assert.equal(init.session_id, sid, "the same session id");
	assert.equal(init.resumed, true, "started with --resume");
	return init;
}

/**
 * A Rho ticket mid-turn (the owner's SLEEP message in flight, like a session
 * whose ticket test answers mid-turn) whose e2e job yields (NOVA offline);
 * returns once the yield is in and that turn has ended.
 */
async function waitingTicket(w: YieldWorld, d: DeviceClient, title: string) {
	const s = await yieldSession(w, "rho", title);
	await sessionIdle(w, "rho", s.sid);
	const sent = await d.command(
		"session.send",
		{ sessionId: s.sid, text: "SLEEP 4000" },
		30_000,
		"rho",
	);
	assert.equal(sent.ok, true, sent.error ?? "");
	await waitFor(
		async () => (await sessionListed(d, "rho", s.sid))?.busy === true,
		"the turn is in flight",
	);
	const pid = (await lastInit(w, s.sid)).pid;
	const { out } = await testUntilYield(w, s);
	assert.equal(out.code, 0, out.text);
	assert.equal(typeof out.res?.waitingTest, "string", `yielded: ${out.text}`);
	const job = String(out.res?.job);
	assert.ok(waitingTestOf(w, s.id), "the ticket waits for tests");
	await waitFor(
		async () => (await echoesOf(w, "rho", s.sid)).includes("SLEEP 4000"),
		"the in-flight turn ended",
		15_000,
	);
	return { ...s, job, pid };
}

/**
 * A Rho ticket whose second turn (`REJECT secs`, sent once its first turn
 * ended) hits a rejected rate limit; returns once its resume is queued and
 * its claude `pid` was closed after that turn (`tr`: its transcript).
 */
async function rejectedTicket(
	w: YieldWorld,
	d: DeviceClient,
	claudeDir: string,
	title: string,
	secs: number,
) {
	const s = await yieldSession(w, "rho", title);
	await sessionIdle(w, "rho", s.sid);
	const sent = await d.command(
		"session.send",
		{ sessionId: s.sid, text: `REJECT ${secs}` },
		30_000,
		"rho",
	);
	assert.equal(sent.ok, true, sent.error ?? "");
	const resume = await waitFor(
		() => w.live.rho?.quota.resumes.find((r) => r.sessionId === s.sid),
		"the quota resume is queued",
	);
	await sessionIdle(w, "rho", s.sid);
	const pid = (await lastInit(w, s.sid)).pid;
	const tr = await closedAfterTurn(w, d, s, pid, claudeDir);
	assert.ok(
		w.live.rho?.quota.resumes.some((r) => r.sessionId === s.sid),
		"the resume is still pending",
	);
	return { ...s, resume, pid, tr };
}

describe("a waiting ticket session's claude is closed after its turn and resumed when woken (FOX-173)", () => {
	test("a ticket waiting for tests ends its turn: its claude process is gone, the session is exited, worktree and transcript stay, the ticket still waits for tests [FOX-173 AC1]", async () => {
		const w = await yieldWorld(500);
		const { claudeDir, d } = await rhoWithDevice(w);
		const a = await waitingTicket(w, d, "FOX-173 AC1");
		await closedAfterTurn(w, d, a, a.pid, claudeDir);
		assert.equal(w.tickets.get(a.id)?.status, "running");
		assert.equal(waitingTestOf(w, a.id)?.job, a.job, "still waiting for tests");
	});

	test("the job ends on NOVA: Rho resumes the same session id in a new claude with the wake-up (job, result, Continue where you left off), in the same transcript [FOX-173 AC2]", async () => {
		const w = await yieldWorld(500);
		const { claudeDir, d } = await rhoWithDevice(w);
		const a = await waitingTicket(w, d, "FOX-173 AC2");
		const tr = await closedAfterTurn(w, d, a, a.pid, claudeDir);
		await yieldRunner(w, "nova");
		const [m] = await waitFor(
			async () => {
				const got = await wakeUps(w, "rho", a.sid, a.job);
				return got.length ? got : undefined;
			},
			`the wake-up of ${a.sid} about ${a.job}`,
			30_000,
		);
		assert.match(m, /passed/i, m);
		assert.ok(m.includes(CONTINUE), m);
		await resumedAfter(w, a.sid, a.pid);
		assert.equal(await transcriptOf(claudeDir, a.sid), tr, "same transcript");
		const text = await readFile(tr, "utf8");
		assert.ok(
			text.includes("SLEEP 4000"),
			"the transcript holds the old turns",
		);
		assert.ok(text.includes(a.job), "and the wake-up's turn");
	});

	test("the owner sends a message to a waiting ticket's closed session: it is resumed and gets that message [FOX-173 AC5]", async () => {
		const w = await yieldWorld(500);
		const { claudeDir, d } = await rhoWithDevice(w);
		const a = await waitingTicket(w, d, "FOX-173 AC5");
		await closedAfterTurn(w, d, a, a.pid, claudeDir);
		const sent = await d.command(
			"session.send",
			{ sessionId: a.sid, text: "owner says hi" },
			30_000,
			"rho",
		);
		assert.equal(sent.ok, true, sent.error ?? "");
		await waitFor(
			async () => (await echoesOf(w, "rho", a.sid)).includes("owner says hi"),
			"the session got the owner's message",
		);
		await resumedAfter(w, a.sid, a.pid);
	});

	test("a ticket's turn cut off by a rejected rate limit, a resume queued: once its result is in, its claude is gone, the session is exited, worktree and transcript stay [FOX-173 AC3]", async () => {
		const w = await yieldWorld(500);
		const { claudeDir, d } = await rhoWithDevice(w);
		const s = await rejectedTicket(w, d, claudeDir, "FOX-173 AC3", 600);
		assert.equal(s.resume.ticket, s.id);
	});

	test("a quota-paused ticket whose claude was closed: at the reset Rho resumes the same session id in a new claude with the resume message, in the same transcript [FOX-173 AC4]", async () => {
		const w = await yieldWorld(500);
		const { claudeDir, d } = await rhoWithDevice(w);
		const s = await rejectedTicket(w, d, claudeDir, "FOX-173 AC4", 8);
		const { pid, tr } = s;
		await waitFor(
			async () => (await echoesOf(w, "rho", s.sid)).includes(RESUME_TEXT),
			"the resume message at the reset",
			30_000,
		);
		await resumedAfter(w, s.sid, pid);
		assert.equal(await transcriptOf(claudeDir, s.sid), tr, "same transcript");
		assert.ok((await readFile(tr, "utf8")).includes(RESUME_TEXT));
	});
});
