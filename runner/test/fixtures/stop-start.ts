/** FOX-395: a runner stopped while it is about to send a message. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import type { Runner } from "../../src/runner.ts";
import { processAlive } from "./cancel-cleanup.ts";
import {
	type FinishWorld,
	finishHolds,
	finishTeardown,
} from "./finish-world.ts";
import { sessionDirs } from "./reassign.ts";
import { sleep, waitFor } from "./util.ts";

/** Longer than a stop() that does not wait for the held start takes. */
const STOP_WAITS_MS = 6_000;
const QUIET_MS = 3_000;

export interface Hold {
	reached: boolean;
	release(): void;
}

const holds: Hold[] = [];

/** The runner's next message `text` waits just before it is sent. */
export function holdSend(r: Runner, text: string) {
	const released = Promise.withResolvers<void>();
	const hold: Hold = { reached: false, release: () => released.resolve() };
	holds.push(hold);
	const { sessions } = r;
	const send = sessions.send;
	sessions.send = async (...a: Parameters<typeof send>) => {
		if (a[1] !== text) return send.apply(sessions, a);
		sessions.send = send;
		hold.reached = true;
		await released.promise;
		return send.apply(sessions, a);
	};
	return hold;
}

export const reachedIn = (hold: Hold, what: string) =>
	waitFor(() => hold.reached, what, 20_000);

/**
 * Stops NOVA with `hold` still held; only a stop() that waits for the held
 * start gets it released.
 */
export async function stopHeld(w: FinishWorld, hold: Hold) {
	const timer = setTimeout(hold.release, STOP_WAITS_MS);
	const r = w.live.nova;
	assert.ok(r, "NOVA runs");
	try {
		await r.stop();
	} finally {
		clearTimeout(timer);
		delete w.live.nova;
	}
}

/** The live claude processes of NOVA's sessions, their sandboxes included. */
async function claudesOf(w: FinishWorld) {
	const sids = await sessionDirs(w, "nova");
	return readdirSync("/proc")
		.filter((p) => /^\d+$/.test(p))
		.map(Number)
		.filter((pid) => {
			let line = "";
			try {
				line = readFileSync(`/proc/${pid}/cmdline`, "utf8");
			} catch {}
			return (
				line.includes("fake-claude") &&
				sids.some((s) => line.includes(s)) &&
				processAlive(pid)
			);
		});
}

/** NOVA has stopped: none of its claudes runs, and none appears for a while. */
export async function noClaudeLeft(w: FinishWorld) {
	await waitFor(
		async () => (await claudesOf(w)).length === 0,
		"no claude of the runner alive after stop() returned",
		1_000,
	);
	await finishHolds(
		async () => (await claudesOf(w)).length === 0,
		"a claude of the runner appeared after stop() returned",
		QUIET_MS,
	);
}

/** `afterEach`: the world closed and every claude of it gone, late ones too. */
export async function stopStartCleanup(w: FinishWorld | undefined) {
	const held = holds.splice(0);
	// Of a runner that has stopped: its process would be gone.
	if (w?.live.nova) for (const h of held) h.release();
	let down = false;
	const teardown = finishTeardown().finally(() => {
		down = true;
	});
	const seen = new Map<number, number>();
	for (let quietSince = Date.now(); w; await sleep(100)) {
		const pids = await claudesOf(w);
		for (const pid of pids) {
			const since = seen.get(pid) ?? Date.now();
			seen.set(pid, since);
			// Killed earlier, its exit would come before the runner listens for it.
			if (Date.now() - since < 500) continue;
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
		if (pids.length || !down) quietSince = Date.now();
		if (Date.now() - quietSince > 1_500) break;
	}
	await teardown;
}
