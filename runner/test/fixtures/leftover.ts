import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { claudePid, processAlive } from "./cancel-cleanup.ts";
import {
	type FinishWorld,
	finishDevice,
	finishRunner,
	finishRunnerProcess,
} from "./finish-world.ts";
import { killRunner } from "./idle-close.ts";
import { shText } from "./sandbox.ts";
import {
	chatRow,
	stoppedCleanup,
	stoppedPage,
	stoppedWorld,
} from "./session-stopped.ts";
import { waitFor } from "./util.ts";

const holds: string[] = [];

export async function leftoverWorld() {
	const w = await stoppedWorld();
	const proc = await finishRunnerProcess(w, "nova");
	const d = await finishDevice(w);
	const { page } = await stoppedPage(w);
	return { w, d, page, proc };
}

/** The shells of held turns outlive a killed claude. */
export async function leftoverCleanup() {
	for (const f of holds.splice(0)) await writeFile(f, "");
	await stoppedCleanup();
}

export async function leftoverChat(
	w: FinishWorld,
	d: DeviceClient,
	prompt: string,
) {
	const { sessionId } = await d.request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: w.clones.nova, prompt });
	return sessionId;
}

/** A message whose turn lasts until `release`. */
export function heldTurn(w: FinishWorld) {
	const file = join(w.dir, `let-go-${holds.length}`);
	holds.push(file);
	return {
		text: shText(
			`for i in $(seq 3000); do [ -e '${file}' ] && break; sleep 0.1; done; echo finished`,
		),
		release: () => writeFile(file, ""),
	};
}

export async function heldOpenChat(w: FinishWorld, d: DeviceClient) {
	const { text, release } = heldTurn(w);
	return { sid: await leftoverChat(w, d, text), release };
}

export async function restartUnder(
	w: FinishWorld,
	proc: Awaited<ReturnType<typeof finishRunnerProcess>>,
	sid: string,
) {
	const pid = await claudePid(w, "nova", sid);
	await killRunner(w, "nova", proc, { spare: true });
	await finishRunner(w, "nova", { quotaRerunMs: 200 });
	assert.ok(processAlive(pid), "the claude outlived the restart");
	return pid;
}

export const listState = async (page: Page, sid: string) =>
	(
		(await chatRow(page, sid)
			.locator("fox-tag:not(.on-runner)")
			.textContent({ timeout: 5_000 })) ?? ""
	).trim();

export const listShows = (page: Page, sid: string, state: string) =>
	waitFor(
		async () => (await listState(page, sid)) === state,
		`the list says ${state}`,
		10_000,
	).catch(async () => {
		assert.equal(await listState(page, sid), state, "the session in the list");
	});
