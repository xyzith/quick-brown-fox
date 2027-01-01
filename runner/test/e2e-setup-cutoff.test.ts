/**
 * FOX-389 end to end: the runner is killed while a new ticket session's
 * .fox/worktree-setup still runs, before its claude ever started; the next
 * runner prepares it again and claude gets the whole ticket. Helpers and how
 * the cut is made: fixtures/setup-cutoff.ts.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import { cancelByOwner, moveTicket } from "./fixtures/cancel-cleanup.ts";
import {
	finishDevice,
	finishDeviceKey,
	finishHolds,
	finishSetup,
	finishTicket,
} from "./fixtures/finish-world.ts";
import { answerReady, autoStart } from "./fixtures/reassign.ts";
import {
	cutInSetup,
	cutoffCleanup,
	cutoffTicket,
	cutoffWorld,
	leftInSetup,
	nextRunner,
	startsWithBrief,
	stillCutOff,
} from "./fixtures/setup-cutoff.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

before(() => finishSetup("fox-e2e-setup-cutoff-"));
afterEach(cutoffCleanup);

describe("a runner killed while a new ticket session's worktree setup runs (FOX-389)", () => {
	test("the next runner prepares the session again and claude's first message is the whole ticket with its picture; the ticket stays running on the same approval, with the runner's note about the restart [FOX-389 AC1]", async () => {
		const c = await cutoffWorld();
		const id = await cutInSetup(c);
		const grant = finishTicket(c.w, id).authorization?.id;

		await nextRunner(c);
		await startsWithBrief(c, id);
		await waitFor(
			() =>
				c.w.tickets
					.events(id)
					.some(
						(e) =>
							e.kind === "progress" &&
							/^runner:/.test(e.text) &&
							/restart/i.test(e.text),
					),
			"the runner's progress note about the restart",
		);
		assert.ok(grant);
		assert.equal(finishTicket(c.w, id).authorization?.id, grant);
	});

	test("the quota gate is shut when the runner restarts: nothing is prepared and no claude starts until it opens, then claude gets the whole ticket [FOX-389 AC2]", async () => {
		const c = await cutoffWorld();
		const id = await cutInSetup(c);
		// Wide: a loaded machine starts the runner slowly.
		const resetsAt = Date.now() + 12_000;
		await writeFile(
			join(c.w.paths.nova.stateDir, "quota.json"),
			JSON.stringify({
				windows: {
					five_hour: { utilization: 0.95, resetsAt, status: "allowed" },
				},
				resumes: [],
				observedAt: Date.now(),
			}),
			{ mode: 0o600 },
		);

		await nextRunner(c);
		assert.equal(c.w.relay.runnerState("nova").quota?.ok, false, "gate shut");
		let looks = 0;
		for (;;) {
			const still = await stillCutOff(c);
			// Read first: what is seen here came before the reset.
			if (Date.now() >= resetsAt) break;
			assert.ok(still, "nothing prepared or started before the reset");
			looks++;
			await sleep(50);
		}
		assert.ok(looks > 10, `watched it before the reset (${looks} looks)`);
		await startsWithBrief(c, id);
	});

	test("auto-start is paused when the runner restarts: nothing is prepared and no claude starts until the owner turns it on, then claude gets the whole ticket [FOX-389 AC3]", async () => {
		const c = await cutoffWorld();
		const d = await finishDevice(c.w);
		const id = await cutInSetup(c, () => autoStart(c.w, d, "nova", false));

		await nextRunner(c);
		assert.equal(c.w.relay.runnerState("nova").autoStart, false, "paused");
		await finishHolds(() => stillCutOff(c), "nothing while paused", 2_000);

		await autoStart(c.w, d, "nova", true);
		await startsWithBrief(c, id);
	});

	test("the hub never heard that the ticket started, so it is still ready; approved again, its start succeeds and claude gets the whole ticket [FOX-389 AC4]", async () => {
		const c = await cutoffWorld();
		const { w, proc } = c;
		const heard = w.relay.onTicket;
		let cut = false;
		w.relay.onTicket = (f, from) => {
			if (f.op !== "start" || cut) return heard?.(f, from);
			cut = true;
			// The runner dies with its op start on the way, its setup script
			// running. Waits without yielding: no answer may go out first.
			const nap = new Int32Array(new SharedArrayBuffer(4));
			for (let i = 0; i < 500 && !existsSync(join(c.ctl.dir, "setups")); i++)
				Atomics.wait(nap, 0, 0, 20);
			proc.kill("SIGKILL");
			throw new Error("lost with the runner");
		};
		const id = await cutoffTicket(c);
		await waitFor(
			() => proc.signalCode !== null && !w.relay.runnerState("nova").online,
			"the runner killed at its op start",
		);
		await leftInSetup(c);
		assert.equal(finishTicket(w, id).status, "ready");
		// By the API: the hub then lets go of the place held for the lost start.
		await moveTicket(w, id, "draft");
		await answerReady(w, finishDeviceKey(), id);

		await nextRunner(c);
		await startsWithBrief(c, id);
	});

	test("the owner cancelled the stuck ticket while the runner was away and approved it again: its start succeeds and claude gets the whole ticket [FOX-389 AC4]", async () => {
		const c = await cutoffWorld();
		const id = await cutInSetup(c);
		await cancelByOwner(c.w, id);
		await moveTicket(c.w, id, "draft");
		await answerReady(c.w, finishDeviceKey(), id);

		await nextRunner(c);
		await startsWithBrief(c, id);
	});
});
