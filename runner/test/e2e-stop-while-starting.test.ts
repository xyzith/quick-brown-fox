/** FOX-395: a stopping runner leaves no claude and keeps the go-on it did not send. */
import assert from "node:assert/strict";
import { afterEach, before, describe, test } from "node:test";
import { ERROR_TEXT } from "../src/quota.ts";
import {
	type FinishWorld,
	finishDevice,
	finishRunner,
	finishSetup,
	finishTicket,
} from "./fixtures/finish-world.ts";
import { idleTicket, turnOver } from "./fixtures/idle-close.ts";
import {
	endingsText,
	receivedBy,
	receivedStays,
	stoppedWorld,
	tellSession,
} from "./fixtures/session-stopped.ts";
import {
	holdSend,
	noClaudeLeft,
	reachedIn,
	stopHeld,
	stopStartCleanup,
} from "./fixtures/stop-start.ts";
import { waitFor } from "./fixtures/util.ts";

let world: FinishWorld | undefined;

before(() => finishSetup("fox-e2e-stop-start-"));
afterEach(async () => {
	const w = world;
	world = undefined;
	await stopStartCleanup(w);
});

/** A ticket session's claude died in its turn; the runner's go-on is held. */
async function goOnHeld() {
	const w = await stoppedWorld();
	world = w;
	const r = await finishRunner(w, "nova");
	const d = await finishDevice(w);
	const t = await idleTicket(w, d, "stopped while going on");
	const hold = holdSend(r, ERROR_TEXT);
	await tellSession(d, t.sid, endingsText("exit"));
	await reachedIn(hold, "the runner goes on with the session");
	return { w, hold, ...t };
}

describe("a runner stopped while a claude is about to start (FOX-395)", () => {
	test("stopped just before the go-on message is sent: no claude afterwards [FOX-395 AC1]", async () => {
		const { w, hold } = await goOnHeld();
		await stopHeld(w, hold);
		hold.release();
		await noClaudeLeft(w);
	});

	test("the go-on message was not sent because the runner stopped: the next start sends it once [FOX-395 AC2]", async () => {
		const { w, hold, id, sid } = await goOnHeld();
		// Still held after stop() returned: that process would be gone.
		await stopHeld(w, hold);
		w.device?.close();
		await finishRunner(w, "nova", { quotaRerunMs: 200 });
		const d = await finishDevice(w);
		await waitFor(
			async () => (await receivedBy(w, sid)).length >= 3,
			"the go-on message",
			10_000,
		).catch(async () => {
			const stop = finishTicket(w, id).sessionStop;
			assert.fail(
				`no go-on message after the restart; the ticket is ${stop ? `marked Session stopped: ${stop.reason}` : "not marked"}`,
			);
		});
		await turnOver(w, d, sid);
		await receivedStays(w, sid, 3, "the go-on message once");
		assert.equal(finishTicket(w, id).status, "running");
		assert.equal(finishTicket(w, id).sessionStop, undefined, "not marked");
	});
});
