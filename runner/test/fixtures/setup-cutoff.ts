/**
 * FOX-389: a ticket session killed with its runner while .fox/worktree-setup
 * still runs, so claude never started (meta.json, no out.jsonl). World:
 * finish-world.ts; the repo's setup script notes each run in an AcceptCtl's
 * dir and waits there while the test holds it. The first runner is a process
 * of its own that gets SIGKILL; the next one runs in the test's process on
 * the same state dir.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AcceptCtl } from "./accept-ctl.ts";
import { answerReceived } from "./art-answer.ts";
import { BACK_CRITERIA, BACK_STORY, BACK_TITLE, hasAll } from "./come-back.ts";
import { imageNames, OLD_IMAGE } from "./come-back-images.ts";
import {
	type FinishWorld,
	finishDeviceKey,
	finishHolds,
	finishRunner,
	finishRunnerProcess,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./finish-world.ts";
import { claudeInits, killRunner } from "./idle-close.ts";
import {
	answerReady,
	runningOn,
	sessionDirs,
	sessionIdle,
} from "./reassign.ts";
import { putFile, waitFor } from "./util.ts";

const SCRIPT = ".fox/worktree-setup";

export interface CutoffWorld {
	w: FinishWorld;
	ctl: AcceptCtl;
	/** NOVA's first runner. */
	proc: Awaited<ReturnType<typeof finishRunnerProcess>>;
}

let ctl: AcceptCtl | undefined;

const holdFile = (c: AcceptCtl) => join(c.dir, "hold");
/** Setup scripts wait from now on, until `releaseSetup`. */
export const holdSetup = (c: AcceptCtl) => writeFile(holdFile(c), "");
export const releaseSetup = (c: AcceptCtl) => rm(holdFile(c));

/** No runner yet; the setup script is held. */
export async function heldSetupWorld(): Promise<Omit<CutoffWorld, "proc">> {
	const c = await AcceptCtl.make();
	ctl = c;
	await holdSetup(c);
	const w = await finishWorld({
		seed: async (work) => {
			await putFile(
				join(work, SCRIPT),
				c.setupScript(
					'while [ -e "$ctl/hold" ]; do sleep 0.05; done\necho 1 >> "$ctl/ended"',
				),
				0o755,
			);
		},
	});
	return { w, ctl: c };
}

/** Only NOVA runs, as its own process; the setup script is held. */
export async function cutoffWorld(): Promise<CutoffWorld> {
	const c = await heldSetupWorld();
	return { ...c, proc: await finishRunnerProcess(c.w, "nova") };
}

/** `afterEach`: a held script goes first, a runner's stop may wait for it. */
export async function cutoffCleanup() {
	await ctl?.end();
	ctl = undefined;
	await finishTeardown();
}

/** An approved ticket with the marker spec and a picture. */
export async function cutoffTicket({ w }: Pick<CutoffWorld, "w">) {
	const { id } = w.tickets.create(
		{
			title: BACK_TITLE,
			repo: "fox",
			story: BACK_STORY,
			acceptance: BACK_CRITERIA,
			images: [OLD_IMAGE],
		},
		"user",
	);
	await answerReady(w, finishDeviceKey(), id);
	return id;
}

const sessionFile = (w: FinishWorld, sid: string, file: string) =>
	join(w.paths.nova.stateDir, "sessions", sid, file);

/** NOVA's sessions whose claude was started (out.jsonl is made then). */
const startedSessions = async (w: FinishWorld) =>
	(await sessionDirs(w, "nova")).filter((s) =>
		existsSync(sessionFile(w, s, "out.jsonl")),
	);

/** The processes of NOVA's worktree-setup runs (the sandbox's too). */
const setupPids = (w: FinishWorld) =>
	readdirSync("/proc")
		.filter((p) => /^\d+$/.test(p))
		.filter((p) => {
			try {
				const cmd = readFileSync(`/proc/${p}/cmdline`, "utf8");
				return cmd.includes(w.paths.nova.stateDir) && cmd.includes(SCRIPT);
			} catch {
				return false;
			}
		})
		.map(Number);

/** What the killed runner left is a session whose setup was cut off; later setups run through. */
export async function leftInSetup(c: CutoffWorld) {
	const { w } = c;
	// The script is gone too, as after a service restart.
	await waitFor(() => {
		for (const p of setupPids(w))
			try {
				process.kill(p, "SIGKILL");
			} catch {}
		return setupPids(w).length === 0;
	}, "the killed runner's setup script gone");
	const sids = await sessionDirs(w, "nova");
	assert.equal(sids.length, 1, "one session");
	assert.ok(existsSync(sessionFile(w, sids[0], "meta.json")), "its meta.json");
	assert.deepEqual(await startedSessions(w), [], "claude never started");
	assert.equal((await c.ctl.setups()).length, 1, "the setup ran once");
	assert.deepEqual(await c.ctl.ended(), [], "and did not end");
	await releaseSetup(c.ctl);
	return sids[0];
}

/** A running ticket whose runner is killed (after `before`) in its session's setup. */
export async function cutInSetup(
	c: CutoffWorld,
	before?: () => Promise<unknown>,
) {
	const id = await cutoffTicket(c);
	const sid = await runningOn(c.w, id, "nova");
	await waitFor(
		async () => (await c.ctl.setups()).length === 1,
		"the setup script runs",
	);
	await before?.();
	await killRunner(c.w, "nova", c.proc, { spare: true });
	assert.equal(await leftInSetup(c), sid);
	assert.equal(finishTicket(c.w, id).status, "running");
	return id;
}

/** NOVA's next runner; it looks at the quota gate often. */
export const nextRunner = ({ w }: CutoffWorld) =>
	finishRunner(w, "nova", { quotaRerunMs: 200 });

/** Nothing was prepared again and no claude started. */
export async function stillCutOff(c: CutoffWorld) {
	return (
		(await c.ctl.setups()).length === 1 &&
		(await startedSessions(c.w)).length === 0
	);
}

/** The first message session `sid`'s claude got is the whole ticket, picture included. */
export async function firstIsBrief(w: FinishWorld, sid: string) {
	const first = await answerReceived(w, "nova", sid, 1);
	hasAll(first.text, [BACK_TITLE, BACK_STORY, ...BACK_CRITERIA]);
	assert.deepEqual(imageNames(first.images), ["old"], "the ticket's picture");
}

/**
 * Ticket `id`'s worktree is prepared again, then one claude starts and its
 * first message is the whole ticket, picture included; the ticket runs.
 */
export async function startsWithBrief(c: CutoffWorld, id: number) {
	const { w } = c;
	const [sid] = await waitFor(async () => {
		const s = await startedSessions(w);
		return s.length > 0 && s;
	}, "claude started").catch(async (e: Error) => {
		throw new Error(
			`${e.message}; ticket ${finishTicket(w, id).status}, setup runs: ${(await c.ctl.setups()).length}, runner log: ${w.logs.nova.slice(-6).join(" | ")}`,
		);
	});
	await firstIsBrief(w, sid);
	assert.equal(await runningOn(w, id, "nova"), sid, "the ticket's session");
	await sessionIdle(w, "nova", sid);
	await finishHolds(
		async () =>
			(await startedSessions(w)).length === 1 &&
			new Set((await claudeInits(w, "nova", sid)).map((i) => i.run)).size === 1,
		"one claude start",
	);
	assert.equal((await c.ctl.setups()).length, 2, "the setup ran again, once");
	assert.deepEqual(await c.ctl.ended(), [1], "and to its end");
	assert.equal(finishTicket(w, id).status, "running");
}
