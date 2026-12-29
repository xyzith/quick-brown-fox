/**
 * The FOX-161 world (yielding a ticket's slot while its test job waits for
 * offline runners): each test its own hub (hub.db file, `testYieldMs`
 * short) with a NOVA and a Rho runner (ids `nova`, `rho`; own homes, clones
 * of one bare `fox-sync` whose fake `.fox/test-*` note where they ran,
 * sleep `slow.txt` seconds and fail when `fail.txt` says 1). The ticket
 * sessions run on Rho (test-e2e off there); NOVA is the only runner that
 * takes e2e jobs and is started only when a test wants it online.
 * Call `yieldSetup` in `before` and `yieldTeardown` in `afterEach`.
 *
 * Interfaces assumed (FOX-161):
 * - createApp option `testYieldMs`; Runner option `testWakeMs`;
 * - a yielded ticket (still running) carries `waitingTest {job, kind, runners, since}`;
 * - the session's `ticket test` / `ticket test wait JOB` then exits 0 with JSON
 *   `{job, waitingTest: "<tells the session to end this turn>"}`;
 * - the wake-up is a built-in user message to the same session (fake claude
 *   echoes it into the session's out.jsonl as "echo: <text>").
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
	type RunnerId,
	type SigningKey,
	signAuthorization,
	type Ticket,
	type TicketKind,
} from "@fox/shared";
import { RunnerStore } from "../../../hub/src/runners.ts";
import { TicketStore } from "../../../hub/src/tickets.ts";
import { DeviceClient } from "../../src/devtools/device.ts";
import { Runner } from "../../src/runner.ts";
import { loadOrCreateRunnerKey } from "../../src/store.ts";
import { jwt, ownerHeaders } from "./access.ts";
import { buildWeb, webDirs } from "./browser.ts";
import type { FinishWorld } from "./finish-world.ts";
import { startHub } from "./hub.ts";
import {
	runningOn,
	sessionInitLine,
	sessionOut,
	worktreeOf,
} from "./reassign.ts";
import { git, runnerCli, sleep, waitFor } from "./util.ts";

const FAKE = fileURLToPath(new URL("./fake-claude.mjs", import.meta.url));
const REL = "work/fox";
export const YIELD_REPOS: Repo[] = [{ name: "fox", path: REL }];
/** The built-in wake-up's phrase (AC4). */
export const CONTINUE = "Continue where you left off";

/** What FOX-161 adds to a running ticket. */
export interface WaitingTest {
	job: string;
	kind: string;
	runners: RunnerId[];
	since: unknown;
}

export type YieldWorld = FinishWorld & {
	marker: string;
	/** The hub's testYieldMs. */
	yieldMs: number;
};

let tmp: string;
let deviceKey: SigningKey;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let world: YieldWorld | undefined;
let n = 0;
let devices: DeviceClient[] = [];
const hubStops = new WeakMap<YieldWorld, () => void>();

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "runner.access" },
		"aud-runner",
	),
});

/** `before`: temp dir and device key; the web build when `web`. */
export async function yieldSetup(o: { web?: boolean } = {}) {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-test-yield-"));
	deviceKey = await generateSigningKey();
	if (o.web) {
		web = await webDirs();
		await buildWeb(web);
	}
}

/** `afterEach`: closes the last world. */
export async function yieldTeardown() {
	for (const d of devices) d.close();
	devices = [];
	if (world) {
		// End every queued job first: a session's `ticket test wait` polls the hub
		// for its job (up to 25 min) and would keep the test process alive.
		for (const id of ["nova", "rho"] as RunnerId[])
			world.relay.setCaps(id, { "test-e2e": false, "test-unit": false });
		await sleep(1_500);
	}
	await world?.close();
	world = undefined;
}

/** The fake e2e suite's one file. */
const E2E_FILE = "fake.e2e.ts";
/** A ticket session's e2e run in this world. */
export const YIELD_E2E = ["test", "e2e", "--file", E2E_FILE];

/** A fake suite `kind`: notes start / end and where it ran, sleeps slow.txt, fails if fail.txt is 1. */
const suite = (marker: string, kind: string) => `#!/usr/bin/env bash
if [[ \${1:-} == --list ]]; then echo ${E2E_FILE}; exit 0; fi
note() { echo "$1 ${kind} $PWD" >> ${JSON.stringify(marker)}; }
note start
sleep "$(cat slow.txt)"
note end
echo "TAP version 13"
if [[ $(cat fail.txt) == 1 ]]; then
	echo "not ok 1 - fake ${kind}"
	echo "1..1"
	echo "# pass 0"
	echo "# fail 1"
	exit 1
fi
echo "ok 1 - fake ${kind}"
echo "1..1"
echo "# pass 1"
echo "# fail 0"
`;

/** The world's hub on `port` (0: any); its stop cuts every socket. */
async function yieldHub(w: YieldWorld, port = 0) {
	const hub = await startHub(
		{
			...(web && { web }),
			tickets: w.tickets,
			runners: w.runners,
			repos: YIELD_REPOS,
			scheduleMs: 100,
			offlineGraceMs: 0,
			testYieldMs: w.yieldMs,
		} as Parameters<typeof startHub>[0],
		port,
	);
	const sockets = new Set<Socket>();
	hub.server.on("connection", (s: Socket) => {
		sockets.add(s);
		s.once("close", () => sockets.delete(s));
	});
	w.http = hub.http;
	w.relay = hub.relay;
	hubStops.set(w, () => {
		hub.made.close();
		hub.server.close();
		for (const s of sockets) s.destroy();
	});
}

/**
 * A hub (`testYieldMs` = `yieldMs`) with NOVA and Rho approved, both
 * limited to one ticket and one test job, NOVA taking no tickets (only
 * tests) and Rho no e2e tests. Order: NOVA, Rho.
 */
export async function yieldWorld(yieldMs: number): Promise<YieldWorld> {
	const dir = join(tmp, `w${++n}`);
	const marker = join(dir, "marker.log");
	const work = join(dir, "seed");
	await mkdir(join(work, ".fox"), { recursive: true });
	git(work, "init", "-q", "-b", "main");
	const files: Record<string, string> = {
		"a.txt": "a0\n",
		"slow.txt": "0\n",
		"fail.txt": "0\n",
		[E2E_FILE]: "\n",
		".fox/test-unit": suite(marker, "unit"),
		".fox/test-e2e": suite(marker, "e2e"),
	};
	for (const [f, body] of Object.entries(files))
		await writeFile(join(work, f), body);
	git(work, "add", ".");
	git(work, "commit", "-qm", "init");
	const up = join(dir, "up.git");
	execFileSync("git", ["clone", "-q", "--bare", work, up]);
	const runners = new RunnerStore(join(dir, "hub.db"));
	const tickets = new TicketStore(join(dir, "hub.db"), undefined, YIELD_REPOS);
	const w = {
		dir,
		up,
		marker,
		yieldMs,
		tickets,
		runners,
		paths: {},
		homes: {},
		clones: {},
		live: {},
		logs: {},
		ops: [],
	} as unknown as YieldWorld;
	for (const [id, name] of [
		["nova", "NOVA"],
		["rho", "Rho"],
	]) {
		const p = {
			configDir: join(dir, `${id}-config`),
			stateDir: join(dir, id),
		};
		await mkdir(p.configDir, { recursive: true, mode: 0o700 });
		await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
		await writeFile(
			join(p.configDir, "devices.json"),
			JSON.stringify([
				{
					kid: deviceKey.kid,
					pub: deviceKey.pub,
					name: "phone",
					pairedAt: "x",
				},
			]),
			{ mode: 0o600 },
		);
		const home = join(dir, `${id}-home`);
		const clone = join(home, REL);
		await mkdir(join(home, "work"), { recursive: true });
		execFileSync("git", ["clone", "-q", "-o", "fox-sync", up, clone]);
		git(clone, "config", "user.email", "t@example.invalid");
		git(clone, "config", "user.name", "t");
		w.paths[id] = p;
		w.homes[id] = home;
		w.clones[id] = clone;
		w.logs[id] = [];
		runners.add((await loadOrCreateRunnerKey(p.configDir)).pub, name, id);
	}
	runners.setOrder(["nova", "rho"]);
	await yieldHub(w);
	for (const id of ["nova", "rho"])
		w.relay.setSettings(id, { limit: 1, testLimit: 1 });
	w.relay.setCaps("nova", { tickets: false });
	w.relay.setCaps("rho", { "test-e2e": false });
	w.close = async () => {
		for (const r of Object.values(w.live)) await r?.stop();
		w.live = {};
		hubStops.get(w)?.();
	};
	world = w;
	return w;
}

/**
 * A real hub restart: the hub stops (every socket cut, its memory-only
 * test queue gone), then a new one opens the same hub.db on the same port.
 */
export async function yieldHubReboot(w: YieldWorld) {
	const port = Number(new URL(w.http).port);
	hubStops.get(w)?.();
	w.tickets.close();
	w.runners.close();
	w.runners = new RunnerStore(join(w.dir, "hub.db"));
	w.tickets = new TicketStore(join(w.dir, "hub.db"), undefined, YIELD_REPOS);
	for (let i = 0; ; i++)
		try {
			await yieldHub(w, port);
			return;
		} catch (e) {
			if (i > 20) throw e;
			await sleep(100);
		}
}

/** Starts runner `id` (a new Runner on its state dir) and waits until the hub has it reported. */
export async function yieldRunner(
	w: YieldWorld,
	id: RunnerId,
	o: Record<string, unknown> = {},
) {
	const r = new Runner({
		paths: w.paths[id],
		repos: YIELD_REPOS,
		home: w.homes[id],
		hubUrl: `${w.http.replace(/^http:/, "ws:")}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m: string) => {
			w.logs[id].push(m);
			if (process.env.FOX_E2E_LOG) console.error(`[${id}] ${m}`);
		},
		selfCheckIntervalMs: 150,
		quotaProbeIdleMs: 3_600_000,
		// Past every testYieldMs here, short enough that a test without a yield fails soon.
		testWaitMs: 10_000,
		testWakeMs: 200,
		...o,
	} as unknown as ConstructorParameters<typeof Runner>[0]);
	await r.start();
	w.live[id] = r;
	await waitFor(
		() => w.relay.runnerState(id).autoStart !== undefined,
		`${id} online and reported`,
	);
	return r;
}

/** A ready ticket on the listed repo (kind `o.kind`, default feature), approved by the device. */
export async function yieldReady(
	w: YieldWorld,
	title: string,
	o: { kind?: TicketKind } = {},
) {
	const id = w.tickets.create(
		{
			title,
			repo: "fox",
			story: `${title}.`,
			acceptance: ["do it"],
			...(o.kind && { kind: o.kind }),
		},
		"user",
	).id;
	w.tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await signAuthorization(deviceKey, w.tickets.get(id) as Ticket),
	);
	return id;
}

/** A ticket running on `role`: its id, session id, worktree and FOX_ env. */
export async function yieldSession(
	w: YieldWorld,
	role: RunnerId,
	title: string,
	o: { kind?: TicketKind } = {},
) {
	const id = await yieldReady(w, title, o);
	const sid = await runningOn(w, id, role);
	const env = (await sessionInitLine(w, role, sid)).foxEnv;
	const wt = worktreeOf(w, role, sid);
	await waitFor(() => existsSync(join(wt, "a.txt")), `worktree of ${sid}`);
	return { id, sid, env, wt };
}

/** The paired phone (the world's device key) on the hub, trusting the started runner `id`; closed by yieldTeardown. */
export async function yieldDevice(w: YieldWorld, id: RunnerId) {
	const r = w.live[id];
	if (!r) throw new Error(`yieldDevice: runner ${id} is not started`);
	const d = await DeviceClient.connect(
		`${w.http.replace(/^http:/, "ws:")}/admin/ws`,
		await ownerHeaders(),
		deviceKey,
		[{ id, pub: r.pub }],
	);
	devices.push(d);
	await waitFor(() => d.isOnline(id), `the device sees ${id} online`);
	return d;
}

export interface YieldCli {
	code: number | null;
	text: string;
	res?: Record<string, unknown>;
}
/** `fox-runner ticket …` as the session runs it; `res` is its JSON output. */
export async function yieldCli(
	env: Record<string, string>,
	args: string[],
	limitMs?: number,
): Promise<YieldCli> {
	if (limitMs !== undefined) return cliWithin(env, args, limitMs);
	const r = await runnerCli(env, ["ticket", ...args]);
	const out: YieldCli = { code: r.code, text: `${r.stdout}\n${r.stderr}` };
	try {
		out.res = JSON.parse(r.stdout) as Record<string, unknown>;
	} catch {}
	return out;
}

/** yieldCli, killed past `limitMs` (code null, the text says so). */
function cliWithin(
	env: Record<string, string>,
	args: string[],
	limitMs: number,
): Promise<YieldCli> {
	return new Promise((resolve) => {
		// Its own process group, so a kill reaches the node under the bin's wrapper.
		const p = spawn(env.FOX_RUNNER_BIN, ["ticket", ...args], {
			env: { ...process.env, ...env },
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		});
		let stdout = "";
		let stderr = "";
		p.stdout.on("data", (d) => {
			stdout += d;
		});
		p.stderr.on("data", (d) => {
			stderr += d;
		});
		let killed = false;
		const t = setTimeout(() => {
			killed = true;
			if (p.pid) process.kill(-p.pid, "SIGKILL");
		}, limitMs);
		p.on("close", (code) => {
			clearTimeout(t);
			const out: YieldCli = {
				code: killed ? null : code,
				text: `${killed ? `ticket ${args.join(" ")}: no answer in ${limitMs}ms\n` : ""}${stdout}\n${stderr}`,
			};
			try {
				out.res = JSON.parse(stdout) as Record<string, unknown>;
			} catch {}
			resolve(out);
		});
	});
}

/** Ticket `id`'s waitingTest flag as the hub stores it. */
export const waitingTestOf = (w: YieldWorld, id: number) =>
	(w.tickets.get(id) as (Ticket & { waitingTest?: WaitingTest }) | undefined)
		?.waitingTest;

/** Ticket `id` as GET /admin/api/tickets/:id gives it. */
export async function apiTicket(w: YieldWorld, id: number) {
	const res = await fetch(`${w.http}/admin/api/tickets/${id}`, {
		headers: await ownerHeaders(),
	});
	const j = (await res.json()) as Record<string, unknown>;
	return (j.ticket ?? j) as Ticket & { waitingTest?: WaitingTest };
}

/** Lines of the fake suites' marker: `{ev, kind, pwd}`. */
export async function suiteRuns(w: YieldWorld) {
	return (await readFile(w.marker, "utf8").catch(() => ""))
		.split("\n")
		.filter(Boolean)
		.map((l) => {
			const [ev, kind, pwd] = l.split(" ");
			return { ev, kind, pwd };
		});
}

/** The texts of the messages session `sid` on `role` got (fake claude's echoes), in order. */
export async function echoesOf(w: FinishWorld, role: RunnerId, sid: string) {
	const texts: string[] = [];
	for (const l of (await sessionOut(w, role, sid)).split("\n")) {
		if (!l) continue;
		let o: { type?: string; message?: { content?: unknown } };
		try {
			o = JSON.parse(l);
		} catch {
			continue;
		}
		if (o.type !== "assistant" || !Array.isArray(o.message?.content)) continue;
		for (const c of o.message.content as { type?: string; text?: string }[])
			if (c.type === "text" && c.text?.startsWith("echo: "))
				texts.push(c.text.slice("echo: ".length));
	}
	return texts;
}

/** The wake-up messages (those naming `needle`, e.g. the job id) the session got. */
export async function wakeUps(
	w: YieldWorld,
	role: RunnerId,
	sid: string,
	needle: string,
) {
	return (await echoesOf(w, role, sid)).filter((t) => t.includes(needle));
}

/**
 * The session's `ticket test e2e` until the ticket yields: asserts nothing,
 * returns the CLI's output and when the flag was first seen (ms after the
 * call began, performance.now), polling the hub every 50ms meanwhile.
 */
export async function testUntilYield(
	w: YieldWorld,
	s: { id: number; env: Record<string, string> },
	args: string[] = YIELD_E2E,
) {
	const t0 = performance.now();
	let flaggedAfter: number | undefined;
	let done = false;
	const watch = (async () => {
		while (!done) {
			if (flaggedAfter === undefined && waitingTestOf(w, s.id))
				flaggedAfter = performance.now() - t0;
			await sleep(50);
		}
	})();
	// `ticket test wait` waits the full 25 min: past `w.yieldMs` + 15s the
	// call counts as not having yielded (the world's close ends the CLI).
	const limit = w.yieldMs + 15_000;
	const out = await yieldCli(s.env, args, limit);
	done = true;
	await watch;
	if (flaggedAfter === undefined && waitingTestOf(w, s.id))
		flaggedAfter = performance.now() - t0;
	return { out, flaggedAfter, tookMs: performance.now() - t0 };
}

/** The commit fox-sync's ref of test job `job` names (while the job has not run yet). */
export const jobCommit = (w: YieldWorld, job: string) =>
	git(w.up, "rev-parse", `refs/fox/test/${job}`).trim();
