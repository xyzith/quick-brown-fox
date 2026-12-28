/**
 * FOX-262 end to end: "Prepare to shut down" on a runner's card. The runner
 * takes no new ticket and no new test job, tells each ticket session in a
 * turn to stop and note its progress, and goes on by itself after a reboot
 * (another boot id) or once the owner resumes auto-start. World:
 * finish-world.ts (AC4: test-yield.ts, for a real e2e job in the hub's queue).
 *
 * What a session was told is read from fake claude's echoes, one per ended
 * turn: a message sent during a turn is read, and echoed, after that turn.
 * The words of the messages are free; see `isStop` and `isGoOn`.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import type { RunnerId } from "@fox/shared";
import type { Locator } from "playwright";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket } from "../src/paths.ts";
import { agentCard, agentPage } from "./fixtures/agents.ts";
import { closeBrowser, runnerDetails } from "./fixtures/browser.ts";
import { busyOn } from "./fixtures/cancel-cleanup.ts";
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
	turnOver,
} from "./fixtures/idle-close.ts";
import {
	autoStart,
	runningOn,
	sessionIdle,
	stopRunner,
} from "./fixtures/reassign.ts";
import {
	echoesOf,
	suiteRuns,
	YIELD_E2E,
	yieldCli,
	yieldDevice,
	yieldRunner,
	yieldSession,
	yieldSetup,
	yieldTeardown,
	yieldWorld,
} from "./fixtures/test-yield.ts";
import { button } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

const PREPARE = "Prepare to shut down";
const PAUSE = "Pause auto-start";
const RESUME = "Resume auto-start";
const PREPARING = /preparing to shut down/i;
const SAFE = /safe to shut down/i;
/** A turn that never ends within a test (fake claude). */
const ENDLESS = "SLEEP 3600000";
/** Two boots of one machine; the runner looks at due resumes this often. */
const BOOT_1 = { bootId: "boot-1", quotaRerunMs: 200 };
const BOOT_2 = { bootId: "boot-2", quotaRerunMs: 200 };

let world: FinishWorld | undefined;

async function newWorld(limit: number) {
	world = await finishWorld();
	world.relay.setLimits({ nova: limit, rho: 1 });
	return world;
}

/** The message that tells a session to stop. */
const isStop = (text: string) =>
	/shutting down/i.test(text) && text.includes("ticket progress");
/** The message that tells it to go on (sent after a reboot or a cancel). */
const isGoOn = (text: string) => /ticket show|progress/i.test(text);

/** A ticket started on NOVA with `prompt` as the owner's note, in its first turn. */
async function busyTicket(
	w: FinishWorld,
	d: DeviceClient,
	title: string,
	prompt: string,
) {
	const id = await finishReady(w, title, { prompt });
	const sid = await runningOn(w, id, "nova");
	await busyOn(d, "nova", sid);
	return { id, sid };
}

/** Echo number `n` (from 0) of the session on NOVA. */
const echoAt = (w: FinishWorld, sid: string, n: number, what: string) =>
	waitFor(async () => (await echoesOf(w, "nova", sid))[n], what, 30_000);

/** The session stopped as told: its first turn ended, then the stop message's. */
async function stoppedAsTold(w: FinishWorld, d: DeviceClient, sid: string) {
	const text = await echoAt(w, sid, 1, `${sid} is told to stop`);
	assert.ok(isStop(text), `the stop message: ${text}`);
	await turnOver(w, d, sid);
	return text;
}

/** The session's echoes stay `n` for `ms`. */
const staysAt = (
	w: FinishWorld,
	sid: string,
	n: number,
	what: string,
	ms = 2_000,
) =>
	finishHolds(
		async () => (await echoesOf(w, "nova", sid)).length === n,
		what,
		ms,
	);

/** A page paired with NOVA, and NOVA's card in the Runners tab. */
async function novaCard(w: FinishWorld) {
	const { page } = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
	return { page, card: await agentCard(page, "nova") };
}

const press = (card: Locator, name: string) =>
	button(card, name).click({ timeout: 5_000 });

/** The card's text shows `want` (and none of `not`). */
async function cardShows(card: Locator, want: RegExp, not?: RegExp) {
	let text = "";
	await waitFor(
		async () => {
			text = await card.innerText();
			return want.test(text) && !not?.test(text);
		},
		`the card shows ${want}`,
		15_000,
	).catch((e: Error) => {
		throw new Error(`${e.message}; it shows ${JSON.stringify(text)}`);
	});
}

/** The numbers shown with "preparing to shut down" ([] when it is not shown). */
async function busyCounts(card: Locator): Promise<number[]> {
	const text = await card.evaluate((c) => {
		// The innermost element with the words, or the nearest around it with a digit.
		let hit = [...c.querySelectorAll("*")]
			.filter(
				(e) =>
					e.checkVisibility() &&
					/preparing to shut down/i.test(e.textContent ?? ""),
			)
			.at(-1);
		while (hit && hit !== c && !/\d/.test(hit.textContent ?? ""))
			hit = hit.parentElement ?? undefined;
		return hit?.textContent ?? "";
	});
	return (text.match(/\d+/g) ?? []).map(Number);
}

const showsBusy = (card: Locator, n: number) =>
	waitFor(
		async () => (await busyCounts(card)).includes(n),
		`the card says preparing to shut down with ${n} busy`,
		20_000,
	);

/** "Prepare to shut down" from the device, no page. */
async function prepare(d: DeviceClient, role: RunnerId) {
	const a = await d.command("runner.shutdown", {}, undefined, role);
	assert.equal(a.ok, true, `runner.shutdown: ${a.error}`);
}

/** Ticket `id` stays ready, never run, for `ms`. */
const notStarted = (w: FinishWorld, id: number, ms = 2_000) =>
	finishHolds(
		() => {
			const t = finishTicket(w, id);
			return t.status === "ready" && t.ranOn === undefined;
		},
		`FOX-${id} is not started`,
		ms,
	);

describe("Prepare to shut down (FOX-262)", () => {
	before(() => finishSetup("fox-e2e-prepare-shutdown-", { web: true }));
	afterEach(async () => {
		const w = world;
		world = undefined;
		// A runner's stop waits for the turns of its claudes: endless ones go first.
		if (w) await killClaudes(w, "nova");
		await finishTeardown();
	});
	after(closeBrowser);

	test("two runners online with auto-start on: once I press Prepare to shut down on the first one's card, a ticket that becomes ready starts on the second [FOX-262 AC1]", async () => {
		const w = await newWorld(3);
		await finishRunner(w, "nova");
		await finishRunner(w, "rho");
		const { card } = await novaCard(w);
		// The first in the order takes tickets, and has room for more.
		await runningOn(w, await finishReady(w, "before"), "nova");

		await press(card, PREPARE);
		await waitFor(
			() => w.relay.runnerState("nova").autoStart === false,
			"NOVA takes no new tickets",
		);
		const next = await finishReady(w, "after");
		await runningOn(w, next, "rho");
	});

	test("pressing Prepare to shut down sends the stop message only to the ticket session in a turn, not to one whose turn is over (it waits for the owner) nor to a plain chat in a turn; the tickets stay running [FOX-262 AC2]", async () => {
		const w = await newWorld(3);
		await finishRunner(w, "nova");
		const d = await finishDevice(w);
		await waitFor(() => d.isOnline("nova"), "the device sees NOVA");
		const { card } = await novaCard(w);
		const idle = await idleTicket(w, d, "waits for the owner");
		const { sessionId: chat } = await d.request<
			{ sessionId: string },
			"session.create"
		>("session.create", { cwd: w.clones.nova, prompt: "SLEEP 9000" });
		const busy = await busyTicket(w, d, "in a turn", "SLEEP 8000");
		await busyOn(d, "nova", chat);

		await press(card, PREPARE);
		await stoppedAsTold(w, d, busy.sid);
		// The chat's turn is over too: a message to it would be read by now.
		await echoAt(w, chat, 0, "the chat's turn ends");
		await staysAt(w, busy.sid, 2, "one stop message only");
		await staysAt(w, idle.sid, 1, "nothing sent: its turn was over", 500);
		await staysAt(w, chat, 1, "nothing sent: a plain chat", 500);
		for (const t of [busy, idle])
			assert.equal(finishTicket(w, t.id).status, "running");
	});

	test("while preparing, the card says preparing to shut down with how many are still busy, counting down; once nothing is busy it says safe to shut down [FOX-262 AC3]", async () => {
		const w = await newWorld(1);
		await finishRunner(w, "nova");
		const d = await finishDevice(w);
		await waitFor(() => d.isOnline("nova"), "the device sees NOVA");
		const { card } = await novaCard(w);
		const { sessionId: chat } = await d.request<
			{ sessionId: string },
			"session.create"
		>("session.create", { cwd: w.clones.nova, prompt: ENDLESS });
		await busyOn(d, "nova", chat);
		const t = await busyTicket(w, d, "in a turn", "SLEEP 10000");
		const before = await card.innerText();
		assert.doesNotMatch(before, PREPARING);
		assert.doesNotMatch(before, SAFE);

		await press(card, PREPARE);
		await showsBusy(card, 2);
		assert.doesNotMatch(await card.innerText(), SAFE);
		await stoppedAsTold(w, d, t.sid);
		await showsBusy(card, 1);
		await finishHolds(
			async () => !SAFE.test(await card.innerText()),
			"not safe while a turn runs",
		);
		await d.request("session.interrupt", { sessionId: chat });
		await cardShows(card, SAFE, PREPARING);
	});

	test("a runner preparing to shut down is started with another boot id: auto-start is on, and both the session that stopped as told and the one killed in its turn get a message to go on, and do [FOX-262 AC5]", async () => {
		const w = await newWorld(3);
		// A process of its own, with this machine's boot id.
		const proc = await finishRunnerProcess(w, "nova");
		const d = await finishDevice(w);
		await waitFor(() => d.isOnline("nova"), "the device sees NOVA");
		const cut = await busyTicket(w, d, "cut off", ENDLESS);
		const stopped = await busyTicket(w, d, "stops as told", "SLEEP 6000");
		await prepare(d, "nova");
		const stop = await stoppedAsTold(w, d, stopped.sid);
		assert.equal((await sessionListed(d, "nova", cut.sid))?.busy, true);

		// The machine goes down.
		await killRunner(w, "nova", proc);
		const had = {
			cut: (await echoesOf(w, "nova", cut.sid)).length,
			stopped: (await echoesOf(w, "nova", stopped.sid)).length,
		};

		await finishRunner(w, "nova", BOOT_2);
		await waitFor(
			() => w.relay.runnerState("nova").autoStart === true,
			"auto-start is on after the reboot",
		);
		for (const [s, n] of [
			[stopped, had.stopped],
			[cut, had.cut],
		] as const) {
			const text = await echoAt(w, s.sid, n, `${s.sid} is told to go on`);
			assert.ok(isGoOn(text), `the message to go on: ${text}`);
			assert.notEqual(text, stop, "not the stop message again");
			await sessionIdle(w, "nova", s.sid);
			const inits = await claudeInits(w, "nova", s.sid);
			assert.equal(inits.at(-1)?.resumed, true, "claude --resume");
			assert.notEqual(inits.at(-1)?.pid, inits[0].pid, "a new claude");
			await staysAt(w, s.sid, n + 1, "one message to go on", 1_000);
			assert.equal(finishTicket(w, s.id).status, "running");
		}
		await runningOn(w, await finishReady(w, "next"), "nova");
	});

	test("a runner preparing to shut down is started again with the same boot id: it is still preparing, starts no ticket and sends the stopped session nothing, until auto-start is resumed [FOX-262 AC6]", async () => {
		const w = await newWorld(2);
		await finishRunner(w, "nova", BOOT_1);
		const d = await finishDevice(w);
		await waitFor(() => d.isOnline("nova"), "the device sees NOVA");
		const { card } = await novaCard(w);
		const t = await busyTicket(w, d, "stops as told", "SLEEP 5000");
		await press(card, PREPARE);
		await stoppedAsTold(w, d, t.sid);
		await cardShows(card, SAFE);

		await stopRunner(w, "nova");
		await finishRunner(w, "nova", BOOT_1);
		assert.equal(w.relay.runnerState("nova").autoStart, false);
		const next = await finishReady(w, "next");
		// Many of the runner's looks (quotaRerunMs) and the hub's (100ms).
		await notStarted(w, next, 3_000);
		await staysAt(w, t.sid, 2, "the stopped session is left alone", 500);
		assert.equal(w.relay.runnerState("nova").autoStart, false);
		await card.locator(".runner-online", { hasText: /^online$/ }).waitFor();
		await cardShows(card, SAFE);

		// It could have done both all along.
		await autoStart(w, d, "nova", true);
		await runningOn(w, next, "nova");
		assert.ok(isGoOn(await echoAt(w, t.sid, 2, "the stopped one goes on")));
	});

	test("I press Resume auto-start on a runner preparing to shut down: auto-start is on, the stopped session gets a message to go on, and the card says nothing of a shutdown any more [FOX-262 AC7]", async () => {
		const w = await newWorld(2);
		await finishRunner(w, "nova", BOOT_1);
		const d = await finishDevice(w);
		await waitFor(() => d.isOnline("nova"), "the device sees NOVA");
		const { card } = await novaCard(w);
		const t = await busyTicket(w, d, "stops as told", "SLEEP 5000");
		await press(card, PREPARE);
		const stop = await stoppedAsTold(w, d, t.sid);
		await cardShows(card, SAFE);

		await press(card, RESUME);
		await waitFor(
			() => w.relay.runnerState("nova").autoStart === true,
			"auto-start is on again",
		);
		const text = await echoAt(w, t.sid, 2, "the stopped session goes on");
		assert.ok(isGoOn(text), `the message to go on: ${text}`);
		assert.notEqual(text, stop, "not the stop message again");
		await waitFor(async () => {
			const shown = await card.innerText();
			return !PREPARING.test(shown) && !SAFE.test(shown);
		}, "the card says nothing of a shutdown");
		await staysAt(w, t.sid, 3, "one message to go on", 1_000);
		await runningOn(w, await finishReady(w, "next"), "nova");
	});

	test("a runner that is just paused is started with another boot id: it stays paused, starts no ticket and wakes no session [FOX-262 AC8]", async () => {
		const w = await newWorld(2);
		await finishRunner(w, "nova", BOOT_1);
		const d = await finishDevice(w);
		await waitFor(() => d.isOnline("nova"), "the device sees NOVA");
		const t = await idleTicket(w, d, "waits for the owner");
		await autoStart(w, d, "nova", false);
		await stopRunner(w, "nova");

		await finishRunner(w, "nova", BOOT_2);
		assert.equal(w.relay.runnerState("nova").autoStart, false);
		const next = await finishReady(w, "next");
		await notStarted(w, next, 3_000);
		assert.equal(w.relay.runnerState("nova").autoStart, false);
		await staysAt(w, t.sid, 1, "no session is woken", 500);
		// The pause alone held it.
		await autoStart(w, d, "nova", true);
		await runningOn(w, next, "nova");
	});

	test("the card itself, Details closed, has Pause auto-start and Prepare to shut down and both work; Details has neither [FOX-262 AC9]", async () => {
		const w = await newWorld(1);
		await finishRunner(w, "nova");
		const { page, card } = await novaCard(w);
		const autoStartIs = (on: boolean) =>
			waitFor(
				() => w.relay.runnerState("nova").autoStart === on,
				`auto-start ${on ? "on" : "off"}`,
			);
		assert.equal(await card.locator("dialog[open]").count(), 0);
		for (const name of [PAUSE, PREPARE]) {
			await button(card, name).waitFor({ timeout: 5_000 });
			assert.equal(await button(card, name).isEnabled(), true, name);
		}

		const details = await runnerDetails(card);
		for (const name of [PAUSE, RESUME, PREPARE])
			assert.equal(
				await details.locator("button", { hasText: name }).count(),
				0,
				`no ${name} in Details`,
			);
		await page.keyboard.press("Escape");
		await details.waitFor({ state: "hidden" });

		await press(card, PAUSE);
		await autoStartIs(false);
		assert.doesNotMatch(await card.innerText(), SAFE, "just paused");
		await press(card, RESUME);
		await autoStartIs(true);
		await press(card, PREPARE);
		await autoStartIs(false);
		await cardShows(card, SAFE);
	});
});

describe("test jobs while a runner prepares to shut down (FOX-262)", () => {
	before(() => yieldSetup());
	afterEach(yieldTeardown);

	test("both runners take e2e tests: jobs go to the first in the order, and once that one prepares to shut down the next job goes to the second [FOX-262 AC4]", async () => {
		const w = await yieldWorld(60_000);
		w.relay.setCaps("rho", { "test-e2e": true });
		await yieldRunner(w, "nova");
		await yieldRunner(w, "rho", { testWaitMs: 60_000 });
		const d = await yieldDevice(w, "nova");
		const s = await yieldSession(w, "rho", "runs its tests");
		/** Runs one e2e job; the runner it ran on. */
		const ranOn = async () => {
			const had = (await suiteRuns(w)).length;
			const out = await yieldCli(s.env, YIELD_E2E, 60_000);
			assert.equal(out.res?.pass, 1, `a finished run: ${out.text}`);
			const pwd = (await suiteRuns(w))[had]?.pwd ?? "";
			return (["nova", "rho"] as const).find((r) =>
				[w.homes[r], w.paths[r].stateDir].some((p) =>
					pwd.startsWith(join(p, "/")),
				),
			);
		};
		assert.equal(await ranOn(), "nova", "the first in the order");

		await prepare(d, "nova");
		assert.equal(w.relay.runnerState("nova").online, true);
		assert.equal(await ranOn(), "rho", "the first prepares to shut down");
	});
});
