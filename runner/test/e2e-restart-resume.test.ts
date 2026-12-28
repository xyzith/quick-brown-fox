/**
 * FOX-185 end to end: a runner killed together with its claudes and started
 * again goes on by itself with the ticket sessions whose turn was cut off
 * (no result), and with nothing else. World: finish-world.ts. The first
 * runner is a process of its own that gets SIGKILL, as do its claudes; the
 * next one runs in this process on the same state dir. What is checked is
 * what a session's claude received (out.jsonl replays every user message),
 * the ticket's events at the hub and quota.json. The negative tests also
 * have a cut-off ticket session that is resumed, so the runner is known to
 * have done its look when they say nothing was sent.
 */

import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import type { RunnerId } from "@fox/shared";
import type { DeviceClient } from "../src/devtools/device.ts";
import {
	type FinishWorld,
	finishDevice,
	finishHolds,
	finishReady,
	finishRunner,
	finishRunnerProcess,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import {
	claudeInits,
	idleTicket,
	killClaudes,
	killRunner,
	sessionListed,
} from "./fixtures/idle-close.ts";
import {
	autoStart,
	runningOn,
	sessionIdle,
	sessionOut,
} from "./fixtures/reassign.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

/** A turn that never ends within a test (fake claude). */
const ENDLESS = "SLEEP 3600000";
/** The next runner looks at due resumes and the gate this often. */
const RERUN = 200;

let world: FinishWorld | undefined;

before(() => finishSetup("fox-e2e-restart-resume-"));
afterEach(async () => {
	const w = world;
	world = undefined;
	await finishTeardown();
	// A test that failed before its kill leaves an endless turn behind.
	if (w) for (const r of ["nova", "rho"] as const) await killClaudes(w, r);
});

async function newWorld(limit = 1) {
	world = await finishWorld();
	world.relay.setLimits({ nova: limit, rho: 1 });
	return world;
}

interface Line {
	type?: string;
	message?: { content?: string | { type?: string; text?: string }[] };
}

/** The whole lines of the session's out.jsonl. */
const linesOf = async (w: FinishWorld, role: RunnerId, sid: string) =>
	(await sessionOut(w, role, sid))
		.split("\n")
		.slice(0, -1)
		.map((l) => JSON.parse(l) as Line);

/** A user line's text ("" for a tool result or any other line). */
function userText(l: Line) {
	const c = l.type === "user" ? l.message?.content : undefined;
	return typeof c === "string"
		? c
		: (c ?? []).map((b) => b.text ?? "").join("");
}

/** The messages the session's claude received, in order. */
const messagesOf = async (w: FinishWorld, role: RunnerId, sid: string) =>
	(await linesOf(w, role, sid)).map(userText).filter(Boolean);

/** The session's claude took a message holding `text` and has given no result since. */
const midTurn = (w: FinishWorld, role: RunnerId, sid: string, text = ENDLESS) =>
	waitFor(async () => {
		const lines = await linesOf(w, role, sid);
		const at = lines.findLastIndex((l) => userText(l).includes(text));
		return at >= 0 && !lines.slice(at).some((l) => l.type === "result");
	}, `${sid} mid-turn on ${text}`);

/** A ticket the scheduler started on `role`, its first turn endless. */
async function cutOffTicket(w: FinishWorld, role: RunnerId, title: string) {
	const id = await finishReady(w, title, { prompt: ENDLESS });
	const sid = await runningOn(w, id, role);
	await midTurn(w, role, sid);
	return { id, sid };
}

async function ownerSends(d: DeviceClient, sessionId: string, text: string) {
	const a = await d.command("session.send", { sessionId, text });
	assert.equal(a.ok, true, a.error ?? "");
}

const restart = (w: FinishWorld, role: RunnerId) =>
	finishRunner(w, role, { quotaRerunMs: RERUN });

/**
 * The session gets one more message than `before`, not a repeat of one, and
 * its turn ends, in a new claude resuming the same session. Returns it.
 */
async function resumedWithMessage(
	w: FinishWorld,
	role: RunnerId,
	sid: string,
	before: string[],
) {
	const text = await waitFor(
		async () => (await messagesOf(w, role, sid))[before.length],
		`a resume message in ${sid} after the restart`,
		15_000,
	);
	assert.ok(!before.includes(text), `a message of its own: ${text}`);
	await sessionIdle(w, role, sid);
	const inits = await claudeInits(w, role, sid);
	assert.equal(inits.at(-1)?.resumed, true, "claude started with --resume");
	assert.notEqual(inits.at(-1)?.pid, inits[0].pid, "a new claude");
	return text;
}

/** The runner's own notes on ticket `id` that tell of a restart. */
const restartNotes = (w: FinishWorld, id: number) =>
	w.tickets
		.events(id)
		.filter(
			(e) =>
				e.kind === "progress" &&
				/^runner:/.test(e.text) &&
				/restart/i.test(e.text),
		);

/** For `ms`, the session has received just the messages `texts`. */
const staysAt = (
	w: FinishWorld,
	role: RunnerId,
	sid: string,
	texts: string[],
	what: string,
	ms = 2_000,
) =>
	finishHolds(
		async () => (await messagesOf(w, role, sid)).length === texts.length,
		what,
		ms,
	);

describe("a restarted runner goes on with the ticket sessions its restart cut off (FOX-185)", () => {
	test("runner and claude are killed in a ticket session's turn: the next runner sends that session one message of its own, it resumes and ends the turn, and the ticket has the runner's note about the restart [FOX-185 AC1]", async () => {
		const w = await newWorld();
		const proc = await finishRunnerProcess(w, "nova");
		const a = await cutOffTicket(w, "nova", "cut off");
		const had = await messagesOf(w, "nova", a.sid);
		assert.equal(had.length, 1, "only the ticket's first prompt");
		await killRunner(w, "nova", proc);
		assert.equal(finishTicket(w, a.id).status, "running");

		await restart(w, "nova");
		await resumedWithMessage(w, "nova", a.sid, had);
		await waitFor(
			() => restartNotes(w, a.id).length > 0,
			"the runner's progress note about the restart",
		);
		await staysAt(w, "nova", a.sid, ["", ""], "one resume message only");
		assert.equal(restartNotes(w, a.id).length, 1, "one note");
		assert.equal(finishTicket(w, a.id).status, "running");
		assert.deepEqual(finishTicket(w, a.id).sessions, [a.sid]);
	});

	test("ticket sessions whose last turn has its result (before the kill, or written by claude after the runner was gone) get no message from the restarted runner, while one cut off in a later turn does [FOX-185 AC2]", async () => {
		const w = await newWorld(3);
		const proc = await finishRunnerProcess(w, "nova");
		const d = await finishDevice(w);
		const idle = await idleTicket(w, d, "waits for the owner");
		const late = await idleTicket(w, d, "ends without a runner");
		const cut = await idleTicket(w, d, "cut off later");
		await ownerSends(d, cut.sid, ENDLESS);
		await midTurn(w, "nova", cut.sid);
		await ownerSends(d, late.sid, "SLEEP 3000");
		await waitFor(
			async () => (await messagesOf(w, "nova", late.sid)).length === 2,
			"the late session took its message",
		);
		const had = {
			idle: await messagesOf(w, "nova", idle.sid),
			late: await messagesOf(w, "nova", late.sid),
			cut: await messagesOf(w, "nova", cut.sid),
		};
		await killRunner(w, "nova", proc, { spare: true });
		await sessionIdle(w, "nova", late.sid);
		await killClaudes(w, "nova");

		await restart(w, "nova");
		await resumedWithMessage(w, "nova", cut.sid, had.cut);
		await staysAt(w, "nova", idle.sid, had.idle, "nothing sent: turn was over");
		await staysAt(w, "nova", late.sid, had.late, "nothing sent: turn ended");
		for (const s of [idle, late]) {
			assert.equal(finishTicket(w, s.id).status, "running");
			assert.equal(restartNotes(w, s.id).length, 0, "no note either");
			assert.equal((await sessionListed(d, "nova", s.sid))?.running, false);
		}
	});

	test("a plain session killed in its turn gets no message from the restarted runner, while the ticket session killed with it does [FOX-185 AC3]", async () => {
		const w = await newWorld();
		const proc = await finishRunnerProcess(w, "nova");
		const d = await finishDevice(w);
		await waitFor(() => d.isOnline("nova"), "the device sees NOVA");
		const cut = await cutOffTicket(w, "nova", "cut off");
		const made = await d.command("session.create", {
			cwd: w.clones.nova,
			prompt: ENDLESS,
		});
		assert.equal(made.ok, true, made.error ?? "");
		const plain = (made.result as { sessionId: string }).sessionId;
		await midTurn(w, "nova", plain);
		const hadCut = await messagesOf(w, "nova", cut.sid);
		await killRunner(w, "nova", proc);

		await restart(w, "nova");
		await resumedWithMessage(w, "nova", cut.sid, hadCut);
		await staysAt(w, "nova", plain, [ENDLESS], "nothing sent: a plain session");
		assert.equal((await sessionListed(d, "nova", plain))?.running, false);
	});

	test("the quota gate is shut when the runner restarts: the cut-off ticket session waits in quota.json's resumes and gets its message only at the reset [FOX-185 AC4]", async () => {
		const w = await newWorld();
		const proc = await finishRunnerProcess(w, "nova");
		const a = await cutOffTicket(w, "nova", "cut off, quota low");
		const had = await messagesOf(w, "nova", a.sid);
		await killRunner(w, "nova", proc);
		const quotaFile = join(w.paths.nova.stateDir, "quota.json");
		// Wide: a loaded machine starts the runner slowly.
		const resetsAt = Date.now() + 15_000;
		await writeFile(
			quotaFile,
			JSON.stringify({
				windows: {
					five_hour: { utilization: 0.95, resetsAt, status: "allowed" },
				},
				resumes: [],
				observedAt: Date.now(),
			}),
			{ mode: 0o600 },
		);

		await restart(w, "nova");
		const resumes = async () =>
			(
				JSON.parse(await readFile(quotaFile, "utf8")) as {
					resumes: { sessionId: string; ticket: number; at: number }[];
				}
			).resumes;
		const pending = await waitFor(
			async () => (await resumes()).find((r) => r.sessionId === a.sid),
			"a pending quota resume of the session",
			8_000,
		);
		assert.equal(pending.ticket, a.id);
		assert.equal(pending.at, resetsAt, "due at the window's reset");
		assert.equal(w.relay.runnerState("nova").quota?.ok, false, "gate shut");
		let looks = 0;
		for (;;) {
			const now = await messagesOf(w, "nova", a.sid);
			// Read first: a message seen here came before the reset.
			if (Date.now() >= resetsAt) break;
			assert.deepEqual(now, had, "nothing sent before the reset");
			looks++;
			await sleep(50);
		}
		assert.ok(looks > 10, `watched it before the reset (${looks} looks)`);
		await resumedWithMessage(w, "nova", a.sid, had);
		await waitFor(
			async () => (await resumes()).length === 0,
			"no resume pending any more",
		);
		await staysAt(w, "nova", a.sid, ["", ""], "one resume message only");
	});

	test("auto-start is paused on the restarted runner: its cut-off ticket session gets no message, nor after auto-start is on again; another runner with auto-start on resumes its own [FOX-185 AC5]", async () => {
		const w = await newWorld();
		const novaProc = await finishRunnerProcess(w, "nova");
		const d = await finishDevice(w);
		const paused = await cutOffTicket(w, "nova", "cut off, paused");
		// NOVA is full: the second ticket goes to Rho.
		const rhoProc = await finishRunnerProcess(w, "rho");
		const control = await cutOffTicket(w, "rho", "cut off, not paused");
		await autoStart(w, d, "nova", false);
		const had = await messagesOf(w, "nova", paused.sid);
		const hadRho = await messagesOf(w, "rho", control.sid);
		await killRunner(w, "nova", novaProc);
		await killRunner(w, "rho", rhoProc);

		const nova = await restart(w, "nova");
		assert.equal(w.relay.runnerState("nova").autoStart, false, "still paused");
		await restart(w, "rho");
		await resumedWithMessage(w, "rho", control.sid, hadRho);
		await staysAt(w, "nova", paused.sid, had, "nothing sent while paused");
		assert.equal(nova.quota.resumes.length, 0, "nothing queued for later");

		await autoStart(w, d, "nova", true);
		// NOVA acts on auto-start again: it takes the next ticket.
		w.relay.setLimits({ nova: 2, rho: 1 });
		await runningOn(w, await finishReady(w, "next"), "nova");
		await staysAt(w, "nova", paused.sid, had, "nothing sent once it is on");
		assert.equal(restartNotes(w, paused.id).length, 0, "no note");
		assert.equal(finishTicket(w, paused.id).status, "running");

		// The owner's own message still resumes it.
		await ownerSends(d, paused.sid, "go on");
		await sessionIdle(w, "nova", paused.sid);
		assert.deepEqual(await messagesOf(w, "nova", paused.sid), [
			...had,
			"go on",
		]);
	});
});
