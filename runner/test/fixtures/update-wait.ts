/**
 * FOX-416 helpers (a runner behind the hub waits for a free moment, or is
 * told to pause and update) on the FOX-68 world (`finish-world.ts`): NOVA
 * runs from an `app` clone at the old commit, a deploy is a real hub reboot
 * on a newer one, and the restart is onRestart plus a new Runner on the same
 * state dir and clone. Turns are held open by a file (fake claude's "SH"),
 * so they end when the test says so, not by a clock.
 *
 * A held turn's reply is no echo, so the echoes of a ticket session started
 * by `heldTicket` are just the messages it got afterwards.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator } from "playwright";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { controlSocket } from "../../src/paths.ts";
import { agentCard, agentPage } from "./agents.ts";
import { busyOn } from "./cancel-cleanup.ts";
import {
	type FinishWorld,
	finishAppClone,
	finishDevice,
	finishHolds,
	finishHubReboot,
	finishMoveMain,
	finishReady,
	finishRunner,
	finishTeardown,
	finishTicket,
	finishUpMain,
	finishWorld,
} from "./finish-world.ts";
import { killClaudes, turnOver } from "./idle-close.ts";
import { runningOn, sessionOut, worktreeOf } from "./reassign.ts";
import { shText } from "./sandbox.ts";
import { echoesOf } from "./test-yield.ts";
import { button } from "./tickets-ui.ts";
import { git, waitFor } from "./util.ts";

export const PAUSE_UPDATE = "Pause and update";
export const RESUME_AUTO = "Resume auto-start";
export const WAITING = /Update waiting\s*·\s*(\d+) busy/i;
export const PAUSING = /Pausing to update\s*·\s*(\d+) busy/i;
export const FAILED = /Update failed/i;
/** Why a checkout with an uncommitted edit is refused. */
export const DIRTY = /uncommitted changes/i;
/** Any of the card's three hints about an update. */
const ANY_HINT = /Update waiting|Update failed|Pausing to update/i;

export interface BehindWorld {
	w: FinishWorld;
	/** NOVA's own checkout (its `app` option), at `old` to begin with. */
	app: string;
	old: string;
	/** The app checkout's HEAD at each restart NOVA made. */
	restarts: string[];
	/** The files that let held turns end. */
	holds: string[];
}

let current: BehindWorld | undefined;

/** A world whose NOVA (not started) has its app clone at the hub's commit. */
export async function behindWorld(
	o: Parameters<typeof finishWorld>[0] = {},
): Promise<BehindWorld> {
	const w = await finishWorld(o);
	w.relay.setLimits({ nova: 3, rho: 3 });
	const old = finishUpMain(w);
	w.hubCommit = old;
	const app = await finishAppClone(w, "nova", old);
	current = { w, app, old, restarts: [], holds: [] };
	return current;
}

/** Starts NOVA on its app clone; called again, it is the restarted runner. */
export const startNova = (u: BehindWorld) =>
	finishRunner(u.w, "nova", {
		app: { dir: u.app },
		onRestart: () => {
			u.restarts.push(git(u.app, "rev-parse", "HEAD"));
			delete u.w.live.nova;
		},
		restartCheckMs: 200,
		quotaRerunMs: 200,
	});

/** `afterEach`: ends the held turns, then the world. */
export async function updateTeardown() {
	const u = current;
	current = undefined;
	if (u) {
		// Its stop first: with its claudes gone it would be idle and update.
		const stopping = u.w.live.nova?.stop();
		delete u.w.live.nova;
		await Promise.all(u.holds.map((f) => writeFile(f, "").catch(() => {})));
		await killClaudes(u.w, "nova");
		await stopping;
	}
	await finishTeardown();
}

/** An edit in NOVA's app clone that nobody committed. */
export const dirtyApp = (u: BehindWorld) =>
	writeFile(join(u.app, "a.txt"), "uncommitted\n");

/**
 * A deploy: the hub comes back on a newer commit of fox-sync's main and NOVA
 * dials in again. Resolves to that commit and a device on the new hub.
 */
export async function deployNewer(u: BehindWorld) {
	const { w } = u;
	const sha = await finishMoveMain(w, "newer.txt", "newer\n");
	w.device?.close();
	w.hubCommit = sha;
	await finishHubReboot(w);
	await waitFor(
		() =>
			w.relay.runnerState("nova").online &&
			w.relay.runnerState("nova").autoStart !== undefined,
		"NOVA is back on the new hub",
		40_000,
	);
	return { sha, d: await updateDevice(w) };
}

/** The paired device, once it sees NOVA. */
export async function updateDevice(w: FinishWorld) {
	const d = await finishDevice(w);
	await waitFor(() => d.isOnline("nova"), "the device sees NOVA");
	return d;
}

/** A turn's text that runs until `file` is there (5 min at most). */
const heldTurn = (file: string) =>
	shText(
		`for i in $(seq 3000); do [ -e '${file}' ] && break; sleep 0.1; done; echo finished`,
	);

/** A session in a held turn: `release` lets that turn end. */
export interface Held {
	sid: string;
	release(): Promise<void>;
}

const held = (u: BehindWorld, sid: string, file: string): Held => {
	u.holds.push(file);
	return { sid, release: () => writeFile(file, "") };
};

/** A ticket started on NOVA, its first turn held. */
export async function heldTicket(
	u: BehindWorld,
	d: DeviceClient,
	title: string,
): Promise<Held & { id: number }> {
	// In its own worktree: its sandbox sees nothing else of the world.
	const id = await finishReady(u.w, title, { prompt: heldTurn(".let-go") });
	const sid = await runningOn(u.w, id, "nova");
	const h = held(u, sid, join(worktreeOf(u.w, "nova", sid), ".let-go"));
	await busyOn(d, "nova", sid);
	return { id, ...h };
}

/** A plain chat on NOVA with `prompt`. */
async function updateChat(u: BehindWorld, d: DeviceClient, prompt: string) {
	const { sessionId } = await d.request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: u.w.clones.nova, prompt });
	return sessionId;
}

/** A plain chat on NOVA, its first turn held. */
export async function heldChat(u: BehindWorld, d: DeviceClient): Promise<Held> {
	const file = join(u.w.dir, `let-go-${u.holds.length}`);
	const sid = await updateChat(u, d, heldTurn(file));
	await busyOn(d, "nova", sid);
	return held(u, sid, file);
}

/** The held turn of `sid` ran to its end: nobody interrupted it. */
export const ranToItsEnd = (u: BehindWorld, sid: string) =>
	waitFor(
		async () =>
			(await sessionOut(u.w, "nova", sid)).includes(
				'"result":"SH 0\\nfinished',
			),
		`the held turn of ${sid} ends by itself`,
		30_000,
	);

/** Message number `n` (from 0) the session on NOVA got after its held turn. */
export const gotMessage = (
	u: BehindWorld,
	sid: string,
	n: number,
	what: string,
) => waitFor(async () => (await echoesOf(u.w, "nova", sid))[n], what, 40_000);

/** The session has got `n` messages, and gets no more for `ms`. */
export async function gotOnly(
	u: BehindWorld,
	sid: string,
	n: number,
	what: string,
	ms = 2_000,
) {
	await finishHolds(
		async () => (await echoesOf(u.w, "nova", sid)).length === n,
		what,
		ms,
	);
}

/**
 * Lets the ticket session's turn end: it has been told to stop for the
 * runner's update, and that turn ends too. Resolves to the message.
 */
export async function stopsForUpdate(
	u: BehindWorld,
	d: DeviceClient,
	t: Held,
): Promise<string> {
	await t.release();
	await ranToItsEnd(u, t.sid);
	const text = await gotMessage(u, t.sid, 0, `${t.sid} is told to stop`);
	assert.match(text, /update/i);
	assert.match(text, /ticket progress/);
	assert.doesNotMatch(text, /shut(ting)? ?down/i);
	// With nothing else running NOVA may be stopping for its restart by now.
	if (!u.restarts.length)
		await turnOver(u.w, d, t.sid).catch((e: Error) => {
			if (!u.restarts.length) throw e;
		});
	return text;
}

/** Its next message, number 1, tells the session to go on after the update. */
export async function goesOn(u: BehindWorld, sid: string, stop: string) {
	const text = await gotMessage(u, sid, 1, `${sid} is told to go on`);
	assert.notEqual(text, stop, "not the stop message again");
	assert.match(text, /updat/i);
	assert.doesNotMatch(text, /shut(ting)? ?down/i);
	await gotOnly(u, sid, 2, "one message to go on");
}

/** A page paired with NOVA; its card in the Runners tab, Details closed. */
export async function updateCard(w: FinishWorld) {
	const { page } = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
	return { card: await agentCard(page, "nova") };
}

/**
 * The card shows `want` and none of `not`; resolves to the match. What is in
 * the closed Details is not rendered, so innerText leaves it out.
 */
export async function hintShows(
	card: Locator,
	want: RegExp,
	not?: RegExp,
): Promise<RegExpExecArray> {
	let text = "";
	return waitFor(
		async () => {
			text = await card.innerText();
			return (!not?.test(text) && want.exec(text)) || undefined;
		},
		() =>
			`the card shows ${want}${not ? ` and not ${not}` : ""}; it shows ${JSON.stringify(text)}`,
		20_000,
	);
}

/** The card is online and says nothing of an update any more. */
export async function noHint(card: Locator) {
	await hintShows(card, /\bonline\b/, ANY_HINT);
	assert.equal(await button(card, PAUSE_UPDATE).count(), 0, "no button left");
}

/** Presses `name`; the button may take a moment to show. */
export const pressOn = (card: Locator, name: string) =>
	button(card, name).click({ timeout: 15_000 });

/**
 * Presses Pause and update: the card says so with `busy` at work, which stay
 * mid-turn (long enough for the stop message to reach those it is for).
 */
export async function pauseAndUpdate(
	u: BehindWorld,
	d: DeviceClient,
	card: Locator,
	busy: Held[],
) {
	await pressOn(card, PAUSE_UPDATE);
	const [, n] = await hintShows(card, PAUSING, /Update (waiting|failed)/i);
	assert.equal(Number(n), busy.length, "the turns at work");
	await finishHolds(
		async () => {
			for (const { sid } of busy) await busyOn(d, "nova", sid);
			return u.restarts.length === 0;
		},
		"no restart while a turn runs",
		2_000,
	);
}

/** NOVA stopped itself for its restart, its app clone at `sha`. */
export async function restartedInto(u: BehindWorld, sha: string) {
	await waitFor(
		() => u.restarts.length > 0,
		() => `NOVA restarts; its log: ${u.w.logs.nova.slice(-5).join(" | ")}`,
		40_000,
	);
	assert.deepEqual(u.restarts, [sha], "one restart, into the hub's commit");
	await waitFor(
		() => !u.w.relay.runnerState("nova").online,
		"the old NOVA is offline",
	);
}

/** Ticket `id` stays ready, never run, for `ms`. */
export const waitsUnstarted = (w: FinishWorld, id: number, ms = 3_000) =>
	finishHolds(
		() => {
			const t = finishTicket(w, id);
			return t.status === "ready" && t.ranOn === undefined;
		},
		`FOX-${id} is not started`,
		ms,
	);

/** NOVA's auto-start, as the hub has it, becomes `on`. */
export const novaAutoStart = (w: FinishWorld, on: boolean) =>
	waitFor(
		() => w.relay.runnerState("nova").autoStart === on,
		`NOVA's auto-start is ${on ? "on" : "paused"}`,
		30_000,
	);
