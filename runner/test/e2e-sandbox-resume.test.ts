/**
 * FOX-316 end to end: a sandboxed ticket session goes on after a runner
 * restart and after the owner's interrupt, and is still sandboxed when its
 * claude is resumed (AC5). World and helpers: fixtures/sandbox.ts.
 */
import assert from "node:assert/strict";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, test } from "node:test";
import type { DeviceClient } from "../src/devtools/device.ts";
import {
	finishReady,
	finishSetup,
	finishTicket,
} from "./fixtures/finish-world.ts";
import { runningOn } from "./fixtures/reassign.ts";
import {
	assertSandboxed,
	ownerMessage,
	SANDBOXED_STEPS,
	type SandboxWorld,
	sandboxDevice,
	sandboxRunner,
	sandboxRunnerKilled,
	sandboxTeardown,
	sandboxWorld,
	sessionLines,
	shIn,
	shTicket,
	stepsScript,
} from "./fixtures/sandbox.ts";
import { waitFor } from "./fixtures/util.ts";

before(() => finishSetup("s-"));
afterEach(sandboxTeardown);

/** The same steps, told apart by `tag`. */
const script = (tag: string) => `${stepsScript(SANDBOXED_STEPS)}\n# ${tag}`;

/** The init line of the session's latest turn. */
const lastInit = async (w: SandboxWorld, sid: string) =>
	(await sessionLines(w, sid)).findLast((l) => l.subtype === "init");

const interrupt = async (d: DeviceClient, sessionId: string) => {
	const a = await d.command("session.interrupt", { sessionId });
	assert.ok(a.ok, String(a.error));
};

test("after a runner restart a ticket session takes messages, resumed and still in the sandbox [FOX-316 AC5]", async () => {
	const w = await sandboxWorld();
	await sandboxRunner(w);
	const t = await shTicket(w, "Outlive the runner", script("first"));
	await sandboxRunnerKilled(w);
	await sandboxRunner(w);
	const d = await sandboxDevice(w);
	const r = await shIn(w, d, t.sid, script("after the restart"));
	assert.equal(finishTicket(w, t.id).sessions.at(-1), t.sid, "same session");
	assertSandboxed(w, t, "before the restart");
	assertSandboxed(w, r, "after the restart");
});

test("a turn running through a runner restart ends there, and the session stays in the sandbox [FOX-316 AC5]", async () => {
	const w = await sandboxWorld();
	await sandboxRunner(w);
	const id = await finishReady(w, "Run through it", { prompt: "SLEEP 8000" });
	const sid = await runningOn(w, id, "nova");
	await waitFor(() => lastInit(w, sid), "the turn is running");
	await sandboxRunnerKilled(w);
	await sandboxRunner(w);
	await waitFor(
		async () =>
			(await sessionLines(w, sid)).some(
				(l) => l.type === "result" && l.result?.startsWith("echo: "),
			),
		"the turn ended by itself",
	);
	const d = await sandboxDevice(w);
	assertSandboxed(w, await shIn(w, d, sid, script("later")), "after the turn");
});

test("when the settings of ~/.claude are replaced outside during a turn, the session goes on by itself in a new sandbox and cannot write them [FOX-316 AC2]", async () => {
	const w = await sandboxWorld();
	await sandboxRunner(w);
	const id = await finishReady(w, "Settings saved", {
		prompt: "SLEEP 3600000",
	});
	const sid = await runningOn(w, id, "nova");
	await waitFor(() => lastInit(w, sid), "the turn is running");
	const settings = join(w.home, ".claude/settings.json");
	await writeFile(`${settings}.new`, "{}");
	await rename(`${settings}.new`, settings);
	await waitFor(
		async () =>
			(await sessionLines(w, sid)).some(
				(l) => l.type === "result" && l.result?.includes("settings"),
			),
		"it was told to go on",
	);
	assert.equal((await lastInit(w, sid))?.resumed, true, "claude was resumed");
	const d = await sandboxDevice(w);
	const r = await shIn(w, d, sid, 'echo x > "$HOME/.claude/settings.json"');
	assert.notEqual(r.code, 0, r.out);
	assert.match(r.out, /Read-only/);
});

test("after the owner's interrupt a ticket session takes messages, also once its claude had to be resumed, and is still in the sandbox [FOX-316 AC5]", async () => {
	const w = await sandboxWorld();
	await sandboxRunner(w);
	const d = await sandboxDevice(w);
	const id = await finishReady(w, "Interrupted", { prompt: "SLEEP 3600000" });
	const sid = await runningOn(w, id, "nova");
	await waitFor(() => lastInit(w, sid), "the turn is running");
	await interrupt(d, sid);
	await waitFor(
		async () =>
			(await sessionLines(w, sid)).some(
				(l) => l.subtype === "error_during_execution",
			),
		"the turn is interrupted",
	);
	const first = await shIn(w, d, sid, script("after the interrupt"));

	await waitFor(
		async () => (await d.command("session.close", { sessionId: sid })).ok,
		"its claude closed",
	);
	const second = await shIn(w, d, sid, script("after the close"));
	assert.equal((await lastInit(w, sid))?.resumed, true, "claude was resumed");
	await ownerMessage(d, sid, "still there?");
	await waitFor(
		async () =>
			(await sessionLines(w, sid)).some(
				(l) => l.type === "result" && l.result === "echo: still there?",
			),
		"it answers",
	);
	assertSandboxed(w, first, "after the interrupt");
	assertSandboxed(w, second, "after its claude was resumed");
});
