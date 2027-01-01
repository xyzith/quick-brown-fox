/** FOX-357: the mark of a stopped ticket session outlives the runner and the hub. */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishDevice,
	finishHubReboot,
	finishRunner,
	finishRunnerProcess,
	finishSetup,
} from "./fixtures/finish-world.ts";
import { idleTicket, killClaudes, killRunner } from "./fixtures/idle-close.ts";
import {
	appears,
	ENDLESS_TURN,
	endingsText,
	failedWith,
	inEndlessTurn,
	progressOf,
	receivedCount,
	receivedStays,
	statusOf,
	stopNotice,
	stoppedCleanup,
	stoppedPage,
	stoppedWorld,
	type TurnEnding,
	tellSession,
	ticketMarked,
	ticketUnmarked,
} from "./fixtures/session-stopped.ts";
import { openTicket } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

const SECOND = "API Error: 500 the second failure";

before(() => finishSetup("fox-e2e-stopped-restart-", { web: true }));
afterEach(stoppedCleanup);
after(closeBrowser);

/**
 * A ticket session stopped by `endings`, then runner and hub restart. A second
 * ticket cut off in its turn is resumed, so the runner has looked by then.
 */
async function outlivesRestart(endings: TurnEnding[], reason?: string) {
	const w = await stoppedWorld(2);
	const proc = await finishRunnerProcess(w, "nova");
	const d = await finishDevice(w);
	const { page } = await stoppedPage(w);
	const { id, sid } = await idleTicket(w, d, "stopped");
	const cut = await idleTicket(w, d, "cut off by the restart");
	await tellSession(d, cut.sid, ENDLESS_TURN);
	await inEndlessTurn(w, cut.sid);
	await tellSession(d, sid, endingsText(...endings));
	await receivedCount(w, sid, 3);
	await openTicket(page, id);
	await ticketMarked(page, id);
	if (reason) await appears(stopNotice(page, reason));
	const notes = progressOf(w, id).length;

	await killRunner(w, "nova", proc);
	await finishHubReboot(w);
	await finishRunner(w, "nova", { quotaRerunMs: 200 });
	await receivedCount(w, cut.sid, 3);
	await receivedStays(w, sid, 3, "nothing sent because of the restart");
	assert.equal(statusOf(w, id), "running");
	assert.equal(progressOf(w, id).length, notes, "no further progress");
	await page.reload();
	await openTicket(page, id);
	await ticketMarked(page, id);
	if (reason) await appears(stopNotice(page, reason));
}

/**
 * A turn that `message` starts is stopped by an error while the hub is away,
 * and the runner dies before the hub is back.
 */
async function stoppedHubAway(
	message: string,
	stop?: (w: FinishWorld) => Promise<void>,
) {
	const w = await stoppedWorld();
	const proc = await finishRunnerProcess(w, "nova");
	const d = await finishDevice(w);
	const { page } = await stoppedPage(w);
	const { id, sid } = await idleTicket(w, d, "stopped, hub away");
	const meta = join(w.paths.nova.stateDir, "sessions", sid, "meta.json");
	const notes = progressOf(w, id).length;
	await tellSession(d, sid, message);
	await receivedCount(w, sid, 2);
	await finishHubReboot(w, async () => {
		await stop?.(w);
		await waitFor(
			async () => JSON.parse(await readFile(meta, "utf8")).stopped,
			"the stop kept",
		);
		proc.kill("SIGKILL");
		await waitFor(() => proc.signalCode !== null, "the runner killed");
		await killClaudes(w, "nova");
	});
	await receivedStays(w, sid, 2, "nothing sent before the restart");
	return { w, page, id, sid, notes };
}

async function goesOnAfterRestart(...o: Parameters<typeof stoppedHubAway>) {
	const { w, page, id, sid, notes } = await stoppedHubAway(...o);
	await finishRunner(w, "nova", { quotaRerunMs: 200 });
	await receivedCount(w, sid, 3);
	await receivedStays(w, sid, 3, "one message only");
	assert.equal(statusOf(w, id), "running");
	assert.equal(progressOf(w, id).length, notes + 1, "one progress");
	await page.reload();
	await openTicket(page, id);
	await ticketUnmarked(page, id);
}

const FAILS_LATER = `SLEEP 5000\n${endingsText(failedWith("API Error: 529 hub away"))}`;

describe("a stopped ticket session over a restart of runner and hub (FOX-357)", () => {
	test("both turns ended in an error: mark and reason are still there and nothing more is sent [FOX-357 AC9]", () =>
		outlivesRestart(
			[failedWith("API Error: 529 the first failure"), failedWith(SECOND)],
			SECOND,
		));

	test("claude died in its turn and again in the automatic one: the mark is still there and nothing more is sent [FOX-357 AC9]", () =>
		outlivesRestart(["exit", "exit"]));

	test("an error result while the hub is away, then the runner restarts: it goes on once [FOX-357 AC1]", () =>
		goesOnAfterRestart(FAILS_LATER));

	test("claude dies while the hub is away, then the runner restarts: it goes on once [FOX-357 AC1]", () =>
		goesOnAfterRestart(ENDLESS_TURN, (w) => killClaudes(w, "nova")));

	test("the quota gate is shut at the restart: it waits for the reset, not marked [FOX-357 AC7]", async () => {
		const { w, page, id, sid } = await stoppedHubAway(FAILS_LATER);
		const quotaFile = join(w.paths.nova.stateDir, "quota.json");
		const resetsAt = Date.now() + 3_600_000;
		const five_hour = { utilization: 0.95, resetsAt, status: "allowed" };
		await writeFile(
			quotaFile,
			JSON.stringify({
				windows: { five_hour },
				resumes: [],
				observedAt: Date.now(),
			}),
			{ mode: 0o600 },
		);
		await finishRunner(w, "nova", { quotaRerunMs: 200 });
		await waitFor(
			async () =>
				JSON.parse(await readFile(quotaFile, "utf8")).resumes.some(
					(r: { sessionId: string }) => r.sessionId === sid,
				),
			"a pending resume of the session",
		);
		await page.reload();
		await openTicket(page, id);
		await ticketUnmarked(page, id);
		await receivedStays(w, sid, 2, "nothing sent before the reset");
	});
});
