/**
 * FOX-43 end to end: the Claude quota in the header. One hub, a NOVA
 * runner with the fake claude (auto-start off), a DeviceClient (the
 * browser's protocol half) that makes sessions report rate_limit_events
 * and sees the runner frames the hub relays, and the page in headless
 * Chromium, paired the way the owner does. The quota probe tests run last,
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
	RERUN_MS,
	type SessionHistory,
	type SigningKey,
} from "@fox/shared";
import type { Page } from "playwright";
import { loadConfig } from "../../hub/src/config.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner, type RunnerOptions } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, OWNER, ownerHeaders, TEAM } from "./fixtures/access.ts";
import {
	type AdminPage,
	buildWeb,
	closeBrowser,
	launchBrowser,
	openAdmin,
	pairInPage,
	webDirs,
} from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import { gitRepo, sleep, waitFor } from "./fixtures/util.ts";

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
let admin: AdminPage | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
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
	web = await webDirs();
	const built = web && buildWeb(web);
	const hub = await startHub({
		config,
		...(web && { web }),
		runners: store,
		log: () => {},
	});
	server = hub.server;
	made = hub.made;
	const base = hub.base;
	const http = hub.http;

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
	await built;
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(http, ownerHeaders);
		await pairInPage(admin.page, controlSocket(paths), "Playwright #43");
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
	} catch {
		// Each browser test fails on its own (launchBrowser says why).
	}
});

after(async () => {
	await admin?.context.close();
	await closeBrowser();
	device?.close();
	await runner?.stop();
	made?.close();
	server?.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

/** A browser test: without Chromium it fails with the install command. */
const btest = (name: string, fn: (page: Page) => Promise<void>) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin, "the page paired in before()");
		await fn(admin.page);
		await sleep(100);
		assert.deepEqual(admin.errors, []);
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

const status = (page: Page) => page.locator("header .status");
const quota = (page: Page) => status(page).locator("fox-quota");
/** The status line's text, spaces collapsed. */
const statusText = async (page: Page) =>
	((await status(page).textContent()) ?? "").replace(/\s+/g, " ").trim();
/** Each window's percentage span: its text and computed oklch channels. */
const pcts = (page: Page) =>
	quota(page)
		.locator(".quota-pct")
		.evaluateAll((spans) =>
			spans.map((s) => {
				const c = getComputedStyle(s).color;
				const m = /oklch\(([\d.]+) ([\d.]+) ([\d.]+)/.exec(c);
				return {
					text: s.textContent ?? "",
					color: c,
					l: Number(m?.[1]),
					c: Number(m?.[2]),
					h: Number(m?.[3]),
				};
			}),
		);

describe("Claude quota in the header (#43)", () => {
	btest(
		"online with no windows reported: the status line is only NOVA 在線, no quota [FOX-43 AC6]",
		async (page) => {
			await waitFor(
				async () => (await statusText(page)) === "NOVA online",
				"status line",
			);
			assert.equal(await quota(page).count(), 0);
			assert.equal(windows(), undefined);
		},
	);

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

	btest(
		"five_hour 0.66 in 2h10m, seven_day 0.325 in 3d4h: 「5h 66% (2h10m) · 7d 33% (3d4h)」 after NOVA 在線 [FOX-43 AC3]",
		async (page) => {
			await report("RATE 0.66 0.325 7800 273600");
			await waitFor(
				async () =>
					(await statusText(page)) ===
					"NOVA online · NOVA claude 5h 66% (2h10m) · 7d 33% (3d4h)",
				`status line: ${await statusText(page)}`,
			);
			assert.equal(
				(await quota(page).textContent())?.replace(/\s+/g, " ").trim(),
				"5h 66% (2h10m) · 7d 33% (3d4h)",
			);
			// Right after the name of the agent it is of (FOX-230).
			const prev = await quota(page).evaluate(
				(q) => q.previousElementSibling?.textContent,
			);
			assert.equal(prev, "NOVA claude");
		},
	);

	btest(
		"0%, 50% and 100%: same oklch L and C, hue 152, ≈89 and 26.1 [FOX-43 AC4]",
		async (page) => {
			await report("RATE 0 0.5 7800 273600");
			const low = await waitFor(async () => {
				const p = await pcts(page);
				return p[0]?.text === "0%" && p[1]?.text === "50%" && p;
			}, "0% and 50%");
			await report("RATE 1 0.5 7800 273600");
			const high = await waitFor(async () => {
				const p = await pcts(page);
				return p[0]?.text === "100%" && p;
			}, "100%");
			const [zero, half, full] = [low[0], low[1], high[0]];
			for (const x of [zero, half, full])
				assert.ok(Number.isFinite(x.h), `oklch color: ${x.color}`);
			assert.equal(half.l, zero.l);
			assert.equal(full.l, zero.l);
			assert.equal(half.c, zero.c);
			assert.equal(full.c, zero.c);
			assert.ok(Math.abs(zero.h - 152) < 0.05, `0%: ${zero.color}`);
			assert.ok(Math.abs(half.h - 89) < 1, `50%: ${half.color}`);
			assert.ok(Math.abs(full.h - 26.1) < 0.05, `100%: ${full.color}`);
		},
	);

	btest(
		"a window whose resetsAt has passed shows 0%, no reset time, in the 0% green [FOX-43 AC5]",
		async (page) => {
			await report("RATE 0 0.2 7800 273600");
			const green = await waitFor(async () => {
				const p = await pcts(page);
				return p[0]?.text === "0%" && p[0];
			}, "0% green");
			// 7d at 3d4h20m: still 3d4h after the up to 38s wait below.
			await report("RATE 0.9 0.2 2 274800");
			await waitFor(
				async () => (await pcts(page))[0]?.text === "90%",
				"90% first",
			);
			// No new frame: the page itself notices the reset, on its next
			// RERUN_MS re-render (FOX-81).
			await waitFor(
				async () =>
					(await statusText(page)).startsWith(
						"NOVA online · NOVA claude 5h 0% · 7d",
					),
				"5h 0% with no reset time",
				RERUN_MS + 8000,
			);
			const p = await pcts(page);
			assert.equal(p[0].text, "0%");
			assert.equal(p[0].color, green.color);
			assert.match(
				await statusText(page),
				/^NOVA online · NOVA claude 5h 0% · 7d 20% \(3d4h\)$/,
			);
		},
	);

	btest(
		"NOVA offline: no quota shown, the status line says NOVA 離線 as before [FOX-43 AC6]",
		async (page) => {
			assert.ok(await quota(page).count(), "quota shown while online");
			await runner?.stop();
			await waitFor(
				async () => (await statusText(page)) === "NOVA offline",
				"offline status line",
			);
			assert.equal(await quota(page).count(), 0);
			runner = makeRunner();
			await runner.start();
			await waitFor(
				async () =>
					(await statusText(page)).startsWith("NOVA online · NOVA claude 5h"),
				"back online with its quota",
			);
		},
	);

	describe("the quota probe", () => {
		const IDLE = 1500;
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
				quotaProbeTimeoutMs: 2 * IDLE,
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
				4 * IDLE,
			);
			await waitFor(() => !alive(hung.pid), "the hung probe is killed");
			await writeFile(join(probeDir, ".fake-probe"), "DIE");
			await waitFor(
				() => logs.some((l) => /quota probe.*exited/.test(l)),
				"failure logged",
				3 * IDLE + 5000,
			);
			// A turn that ends with no rate_limit_event fails at its result, not by the timeout.
			await writeFile(join(probeDir, ".fake-probe"), "hello");
			const t0 = Date.now();
			await waitFor(
				() =>
					logs.some((l) => /quota probe.*without a rate_limit_event/.test(l)),
				"no-event turn logged",
				3 * IDLE + 5000,
			);
			assert.ok(Date.now() - t0 < 2 * IDLE - 200, "before the timeout");
			assert.ok(dev().isOnline("nova"), "the runner keeps going");
			assert.equal(windows()?.five_hour?.utilization, 0.4, "windows kept");
		});
	});
});
