/**
 * FOX-363: self-checks that take longer than their interval do not queue up
 * before a ticket's start (fixtures/finish-world.ts, a fake claude whose
 * `auth status` is slow while the test says so).
 */
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { RunnerLogin } from "@fox/shared";
import { gateAccount, gateRunner } from "./fixtures/agent-gates.ts";
import {
	finishDeviceKey,
	finishReady,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import {
	answerReady,
	blockOn,
	runningOn,
	sessionIdle,
	stopRunner,
} from "./fixtures/reassign.ts";
import { markerLines } from "./fixtures/repo-world.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

const SLOW = fileURLToPath(
	new URL("./fixtures/slow-auth-claude.mjs", import.meta.url),
);

before(() => finishSetup("fox-e2e-self-check-"));
afterEach(finishTeardown);

test("each self-check takes longer than the interval: an answered ticket runs again after its own check, not after a queue of them; a login is still checked at once [FOX-363 AC7]", async () => {
	const w = await finishWorld();
	const claude = { bin: process.execPath, prefixArgs: [SLOW, w.dir] };
	const slow = join(w.dir, "slow");
	const checks = () => markerLines(join(w.dir, "checks"));
	const { d, agents } = await gateRunner(w, "nova", [gateAccount("1")], {
		claude,
		selfCheckIntervalMs: 150,
	});
	const id = await finishReady(w, "a slow self-check");
	const sid = await runningOn(w, id, "nova");
	await sessionIdle(w, "nova", sid);
	blockOn(w, id, sid);

	try {
		await writeFile(slow, "2000");
		// 20 intervals: what queues up here takes 40 s.
		await sleep(3000);
		const before = (await checks()).length;
		await answerReady(w, finishDeviceKey(), id, "Go on.");
		await waitFor(
			() => finishTicket(w, id).status === "running",
			"the ticket goes on",
		);
		const since = (await checks()).slice(before);
		assert.ok(
			since.some(
				(l) =>
					l.startsWith("start ") && since.includes(l.replace("start", "end")),
			),
			`a whole check between the answer and the start: ${since.join(", ")}`,
		);
	} finally {
		await rm(slow, { force: true });
	}

	// With no timer to do it, the check after a login is the login's own.
	await stopRunner(w, "nova");
	await finishRunner(w, "nova", {
		claude,
		claudeConfigDir: agents[0]?.dir,
		selfCheckIntervalMs: 3_600_000,
	});
	await waitFor(() => d.runner("nova")?.online, "the device sees nova");
	const login = async (body: { action: string; code?: string }) => {
		const ack = await d.command(
			"runner.login",
			{ ...body, agent: "claude" } as RunnerLogin,
			10_000,
			"nova",
		);
		assert.equal(ack.ok, true, ack.error ?? "");
	};
	await login({ action: "start" });
	const quiet = (await checks()).length;
	await login({ action: "code", code: "GOOD#CODE" });
	await waitFor(
		async () => (await checks()).length >= quiet + 2,
		"a self-check after the login",
		5000,
	);
});
