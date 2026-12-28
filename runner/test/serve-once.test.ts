/**
 * One runner per state dir: a bare `fox-runner` prints its usage instead
 * of starting a second runner, and `serve` refuses to start while another
 * runner answers on the control socket (a second one took the socket away
 * from the running runner and fought it for the hub connection).
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const BIN = fileURLToPath(new URL("../bin/fox-runner", import.meta.url));
const run = promisify(execFile);

let dir: string;
const env = () => ({
	...process.env,
	FOX_RUNNER_CONFIG: join(dir, "config"),
	FOX_RUNNER_STATE: join(dir, "state"),
	// Unreachable: the runner must stop before it dials.
	HUB_URL: "ws://127.0.0.1:9/runner/ws",
	CF_ACCESS_CLIENT_ID: "test-id",
	CF_ACCESS_CLIENT_SECRET: "test-secret",
	CLAUDE_CONFIG_DIR: "",
	RUNNER_REPO_ROOT: "",
});

async function cli(args: string[]) {
	try {
		const { stdout, stderr } = await run(BIN, args, {
			env: env(),
			timeout: 60_000,
		});
		return { code: 0, out: stdout + stderr };
	} catch (e) {
		const err = e as { code?: number; stdout?: string; stderr?: string };
		return { code: err.code, out: (err.stdout ?? "") + (err.stderr ?? "") };
	}
}

before(async () => {
	dir = await mkdtemp(join(tmpdir(), "fox-serve-once-"));
});
after(() => rm(dir, { recursive: true, force: true }));

test("a bare fox-runner prints its usage and starts no runner", async () => {
	const r = await cli([]);
	assert.equal(r.code, 2, r.out);
	assert.match(r.out, /usage: fox-runner/);
	assert.doesNotMatch(r.out, /self-check|hub: connected/);
});

test("serve refuses to start while another runner answers on the control socket", async () => {
	const state = join(dir, "state");
	await run("mkdir", ["-p", "-m", "700", state]);
	const sock = join(state, "control.sock");
	const live: Server = createServer((s) => s.end());
	await new Promise<void>((ok) => live.listen(sock, ok));
	try {
		const r = await cli(["serve"]);
		assert.notEqual(r.code, 0, r.out);
		assert.match(r.out, /another runner is running/);
		assert.doesNotMatch(r.out, /hub: connected/);
		// The running one keeps its socket.
		await new Promise<void>((ok, bad) => {
			const s = connect(sock, () => {
				s.end();
				ok();
			});
			s.on("error", bad);
		});
	} finally {
		await new Promise((ok) => live.close(ok));
	}
});
