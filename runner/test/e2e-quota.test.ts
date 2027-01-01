/**
 * FOX-43 end to end: the Claude quota windows a runner reports. One hub, a
 * NOVA runner with the fake claude (auto-start off) and a DeviceClient (the
 * browser's protocol half) that makes sessions report rate_limit_events
 * and sees the runner frames the hub relays. The quota probe tests run last,
 * on a second runner (same key, its own state dir) with short timers.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type DeviceStatus,
	generateSigningKey,
	type SessionHistory,
	type SigningKey,
} from "@fox/shared";
import { loadConfig } from "../../hub/src/config.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { DeviceClient } from "../src/devtools/device.ts";
import type { RunnerPaths } from "../src/paths.ts";
import { Runner, type RunnerOptions } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, OWNER, ownerHeaders, TEAM } from "./fixtures/access.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import { gitRepo, homeIn, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

let tmp: string;
let repo: string;
let server: TestHub["server"] | undefined;
let made: TestHub["made"] | undefined;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let paths: RunnerPaths;
let makeRunner: (o?: Partial<RunnerOptions>) => Runner;
/** Every status the device saw, in order (each runner frame the hub relayed). */
const seen: DeviceStatus[] = [];

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-quota-"));
	repo = await gitRepo(join(tmp, "repo"));
	const config = loadConfig({
		OWNER_EMAILS: OWNER,
		ACCESS_TEAM_DOMAIN: TEAM,
		ACCESS_AUD_HUB: "aud-hub",
		ACCESS_AUD_ADMIN: "aud-admin",
		ACCESS_AUD_RUNNER: "aud-runner",
	});
	const store = new RunnerStore(join(tmp, "hub.db"));
	const hub = await startHub({
		config,
		runners: store,
		log: () => {},
	});
	server = hub.server;
	made = hub.made;
	const base = hub.base;

	paths = { configDir: join(tmp, "config"), stateDir: join(tmp, "state") };
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	const deviceKey: SigningKey = await generateSigningKey();
	await writeFile(
		join(paths.configDir, "devices.json"),
		JSON.stringify([
			{ kid: deviceKey.kid, pub: deviceKey.pub, name: "cli", pairedAt: "x" },
		]),
		{ mode: 0o600 },
	);
	const runnerKey = await loadOrCreateRunnerKey(paths.configDir);
	store.add(runnerKey.pub, "NOVA", "nova");
	makeRunner = (o = {}) =>
		new Runner({
			home: homeIn(tmp),
			paths,
			hubUrl: `${base}/runner/ws`,
			hubHeaders: async () => ({
				"Cf-Access-Jwt-Assertion": await jwt(
					{ common_name: "fox.access" },
					"aud-runner",
				),
			}),
			claude: { bin: process.execPath, prefixArgs: [FAKE] },
			log: () => {},
			selfCheckIntervalMs: 60_000,
			...o,
		});
	runner = makeRunner();
	await runner.start();
	device = await DeviceClient.connect(
		`${base}/admin/ws`,
		await ownerHeaders(),
		deviceKey,
		[{ id: "nova", pub: runnerKey.pub }],
	);
	device.onStatus((s) => seen.push(s));
	await waitFor(() => device?.isOnline("nova"), "NOVA online");
});

after(async () => {
	device?.close();
	await runner?.stop();
	made?.close();
	server?.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
});

const dev = () => device as DeviceClient;
/** A session whose claude reports `line` (fake claude's RATE …), closed after its turn. */
async function report(line: string) {
	const ack = await dev().command("session.create", {
		cwd: repo,
		prompt: line,
	});
	assert.equal(ack.ok, true, ack.error ?? "");
	const { sessionId } = ack.result as { sessionId: string };
	await waitFor(
		async () =>
			(
				await dev().request<SessionHistory, "session.history">(
					"session.history",
					{ sessionId, fromSeq: 0 },
				)
			).events.some((e) => (e.event as { type: string }).type === "result"),
		"its turn",
	);
	await waitFor(
		async () => (await dev().command("session.close", { sessionId })).ok,
		`close ${sessionId}`,
	);
}
const windows = () => dev().runner("nova")?.quota?.windows;

describe("the Claude quota a runner reports (#43)", () => {
	test("a rate_limit_event that only moves five_hour (gate unchanged) sends a new status whose windows the browser gets [FOX-43 AC1]", async () => {
		await report("RATE 0.66 0.325 7800 273600");
		const first = await waitFor(
			() => windows()?.five_hour?.utilization === 0.66 && windows(),
			"first windows",
		);
		assert.equal(first.seven_day?.utilization, 0.325);
		const before = seen.length;
		const gate = JSON.stringify({ ok: dev().runner("nova")?.quota?.ok });
		await report("RATE 0.70 0.325 7800 273600");
		const w = await waitFor(
			() => windows()?.five_hour?.utilization === 0.7 && windows(),
			"five_hour 0.70 relayed",
		);
		assert.ok(seen.length > before, "a new runner frame");
		assert.equal(
			JSON.stringify({ ok: dev().runner("nova")?.quota?.ok }),
			gate,
			"gate same",
		);
		assert.equal(dev().runner("nova")?.quota?.ok, true);
		assert.equal(w.seven_day?.utilization, 0.325);
		const now = Date.now();
		for (const [name, secs] of [
			["five_hour", 7800],
			["seven_day", 273600],
		] as const) {
			const at = w[name]?.resetsAt ?? 0;
			assert.equal(at % 1000, 0, `${name} resetsAt in ms of whole seconds`);
			assert.ok(
				Math.abs(at - (now + secs * 1000)) < 5000,
				`${name} resetsAt ${at} ≈ now + ${secs}s`,
			);
		}
	});

	describe("the quota probe", () => {
		const IDLE = 1500;
		const TIMEOUT = 6 * IDLE;
		let probeDir: string;
		const logs: string[] = [];
		const probeLog = async () =>
			(
				await readFile(join(probeDir, ".fake-probe-log"), "utf8").catch(
					() => "",
				)
			)
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l) as { pid: number; argv: string[] });

		before(async () => {
			await runner?.stop();
			probeDir = join(tmp, "state-probe");
			await mkdir(probeDir, { recursive: true, mode: 0o700 });
			await writeFile(join(probeDir, ".fake-probe"), "RATE 0.4 0.5 7200 86400");
			runner = makeRunner({
				paths: { ...paths, stateDir: probeDir },
				log: (m) => logs.push(m),
				quotaProbeIdleMs: IDLE,
				quotaProbeTimeoutMs: TIMEOUT,
			});
			await runner.start();
			await waitFor(() => dev().isOnline("nova"), "probe runner online");
		});

		test("events within the idle time: no probe; then idle: exactly one `claude -p --model haiku --no-session-persistence`, killed once it reported, its windows sent [FOX-43 AC2]", async () => {
			const end = Date.now() + 2.5 * IDLE;
			while (Date.now() < end) {
				await report("RATE 0.2 0.3 7800 273600");
				await sleep(IDLE / 4);
			}
			assert.deepEqual(await probeLog(), [], "no probe while events come");
			const [one] = await waitFor(
				async () => {
					const l = await probeLog();
					return l.length > 0 && l;
				},
				"a probe",
				3 * IDLE + 5000,
			);
			for (const a of ["-p", "--no-session-persistence"])
				assert.ok(one.argv.includes(a), `${a} in ${one.argv.join(" ")}`);
			assert.equal(one.argv[one.argv.indexOf("--model") + 1], "haiku");
			const w = await waitFor(
				() => windows()?.five_hour?.utilization === 0.4 && windows(),
				"the probe's windows relayed",
			);
			assert.equal(w.seven_day?.utilization, 0.5);
			await waitFor(() => !alive(one.pid), "the probe is killed");
			assert.equal((await probeLog()).length, 1, "exactly one probe");
			assert.equal(runner?.quota.gate.ok, true);
		});

		test("a probe that hangs: no second one while it runs; it times out, is killed and only logged; one that fails or reports nothing is only logged [FOX-43 AC2]", async () => {
			await writeFile(join(probeDir, ".fake-probe"), "SLEEP 60000");
			const n = (await probeLog()).length;
			const [hung] = await waitFor(
				async () => {
					const l = (await probeLog()).slice(n);
					return l.length > 0 && l;
				},
				"the hanging probe",
				2 * IDLE + 5000,
			);
			// Longer than IDLE while it runs: still just the one.
			await sleep(IDLE + 300);
			assert.equal((await probeLog()).length, n + 1, "one probe at a time");
			await waitFor(
				() => logs.some((l) => /quota probe.*timed out/.test(l)),
				"timeout logged",
				TIMEOUT + 5000,
			);
			await waitFor(() => !alive(hung.pid), "the hung probe is killed");
			await writeFile(join(probeDir, ".fake-probe"), "DIE");
			await waitFor(
				() => logs.some((l) => /quota probe.*exited/.test(l)),
				"failure logged",
				IDLE + TIMEOUT + 5000,
			);
			// A turn that ends with no rate_limit_event fails at its result, not by the timeout.
			await writeFile(join(probeDir, ".fake-probe"), "hello");
			const timeouts = () =>
				logs.filter((l) => /quota probe.*timed out/.test(l)).length;
			const before = timeouts();
			await waitFor(
				() =>
					logs.some((l) => /quota probe.*without a rate_limit_event/.test(l)),
				"no-event turn logged",
				IDLE + TIMEOUT + 5000,
			);
			assert.equal(timeouts(), before, "before the timeout");
			assert.ok(dev().isOnline("nova"), "the runner keeps going");
			assert.equal(windows()?.five_hour?.utilization, 0.4, "windows kept");
		});
	});
});
