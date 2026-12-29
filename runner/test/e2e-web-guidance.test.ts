/**
 * FOX-83: the runner starts its sessions, a ticket's and a plain one, with
 * DISABLE_TELEMETRY=1. A NOVA runner with a fake claude that writes down its
 * env (`fixtures/session-env.ts`), in a world of its own
 * (`fixtures/finish-world.ts`).
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import {
	finishDevice,
	finishReady,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { runningOn } from "./fixtures/reassign.ts";
import {
	envDumpClaude,
	FAKE_CLAUDE,
	sessionEnv,
} from "./fixtures/session-env.ts";
import { waitFor } from "./fixtures/util.ts";

/** process.env as it was before this file set CLAUDE_CONFIG_DIR / TMPDIR. */
const saved: Record<string, string | undefined> = {};
let top = "";
let configDir = "";
/**
 * A logged-in look for the runner's own `claude auth status` (FOX-105: a
 * runner whose claude is not logged in takes no ticket).
 */
let loginDir = "";
let dumps = "";

before(async () => {
	for (const k of ["TMPDIR", "CLAUDE_CONFIG_DIR", "DISABLE_TELEMETRY"])
		saved[k] = process.env[k];
	// Everything this file makes (finish-world's dirs too) goes under `top`.
	top = await mkdtemp(join(tmpdir(), "fox-e2e-web-guidance-"));
	process.env.TMPDIR = top;
	configDir = join(top, "claude-config");
	dumps = join(top, "env");
	await mkdir(configDir, { mode: 0o700 });
	await mkdir(dumps, { mode: 0o700 });
	loginDir = join(top, "claude-login");
	await mkdir(loginDir, { mode: 0o700 });
	await writeFile(
		join(loginDir, ".credentials.json"),
		JSON.stringify({
			claudeAiOauth: {
				accessToken: "test-access",
				refreshToken: "test-refresh",
				expiresAt: Date.now() + 3_600_000,
				refreshTokenExpiresAt: Date.now() + 30 * 86_400_000,
				subscriptionType: "max",
				// The real CLI counts a login only with its scopes.
				scopes: ["user:inference", "user:profile"],
			},
		}),
		{ mode: 0o600 },
	);
	// An empty config dir, never this machine's own.
	// DISABLE_TELEMETRY must come from the runner, not from this process.
	process.env.CLAUDE_CONFIG_DIR = configDir;
	delete process.env.DISABLE_TELEMETRY;
	await finishSetup("fox-e2e-web-guidance-world-");
});
afterEach(finishTeardown);
after(async () => {
	for (const [k, v] of Object.entries(saved))
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	await rm(top, { recursive: true, force: true });
});

describe("runner sessions without telemetry (FOX-83)", () => {
	test("a ticket session and a plain session started by the runner get DISABLE_TELEMETRY=1 in their claude's env [FOX-83 AC3]", {
		timeout: 60_000,
	}, async () => {
		const w = await finishWorld();
		await finishRunner(w, "nova", {
			claude: envDumpClaude(dumps, process.execPath, [FAKE_CLAUDE]),
			claudeConfigDir: loginDir,
		});
		const id = await finishReady(w, "看環境");
		const sid = await runningOn(w, id, "nova");
		assert.equal(
			(await sessionEnv(dumps, sid)).DISABLE_TELEMETRY,
			"1",
			"the ticket session",
		);
		const d = await finishDevice(w);
		await waitFor(() => d.isOnline("nova"), "device sees NOVA");
		const ack = await d.command("session.create", {
			cwd: w.clones.nova,
			prompt: "hi",
		});
		assert.equal(ack.ok, true, ack.error ?? "");
		const plain = (ack.result as { sessionId: string }).sessionId;
		assert.equal(
			(await sessionEnv(dumps, plain)).DISABLE_TELEMETRY,
			"1",
			"the plain session",
		);
	});
});
