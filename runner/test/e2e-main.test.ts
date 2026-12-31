/**
 * End to end on loopback, the shell (FOX-67): one real hub app (self-signed
 * Access JWTs), one real runner, a DeviceClient standing in for the browser,
 * fake claude. Its set-up tests pair the device and pause auto-start; then
 * every module in e2e-main/ (by file name) declares its tests through
 * `register(ctx)` (MainCtx, fixtures/e2e-main.ts). A new topic is a new
 * module; this file does not change. E2E_ONLY=<part of a file name> loads
 * only the modules whose name has it (the set-up still runs).
 */

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
	type SessionHistory,
	type Ticket,
} from "@fox/shared";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import type { DeviceClient } from "../src/devtools/device.ts";
import { pair } from "../src/pair-cli.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner, type RunnerOptions } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import { buildWeb, closeBrowser, webDirs } from "./fixtures/browser.ts";
import type { MainCtx } from "./fixtures/e2e-main.ts";
import {
	connectDevice,
	restartTo,
	sessionInit,
	startHub,
	type TestHub,
} from "./fixtures/hub.ts";
import { namedRepos } from "./fixtures/repos.ts";
import { pairedPage } from "./fixtures/tickets-ui.ts";
import { gitRepo, homeIn, tamperTicket, waitFor } from "./fixtures/util.ts";

const CN = "runner.access";
const NO_SESSION = "00000000-0000-4000-8000-000000000000";
const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

let server: TestHub["server"];
let made: TestHub["made"];
let base: string;
let tmp: string;
let paths: RunnerPaths;
let runner: Runner;
let device: DeviceClient;
let relay: Relay;
const dbDir = mkdtempSync(join(tmpdir(), "fox-e2e-db-"));
const dbPath = join(dbDir, "hub.db");
/**
 * The two named repos the pickers show first (temp checkouts: a planner on
 * one needs it on disk), then the temp repos tests run tickets in
 * (registered with listed() as they are made). The page shows the hub's
 * list as it was when it loaded.
 */
const named = namedRepos();
const REPOS = named.repos;
const testRepos: Repo[] = [...REPOS];
const listed = (path: string) => {
	testRepos.push({ name: path, path });
	return path;
};
const tickets = new TicketStore(dbPath, undefined, testRepos);
/** A git repo on main with one commit: tickets run in a worktree of it. */
for (const r of REPOS) gitRepo(r.path, { README: "x\n" });
const OTHER = REPOS[1].path;
/** The named repos as tickets and the repo pickers name them (FOX-59). */
const NOVA_NAME = REPOS[0].name;
const OTHER_NAME = REPOS[1].name;
const runnerLog: string[] = [];

/** Pairs `d` by playing the person at the NOVA terminal, who types `typed(code)`. */
async function pairWith(
	d: DeviceClient,
	typed: (code: string) => string[],
	/** Runs after `d` has asked and before the code is typed. */
	meanwhile?: () => Promise<void>,
) {
	let code = "";
	let started!: () => void;
	const requested = new Promise<void>((r) => {
		started = r;
	});
	const answers: string[] = [];
	const said: string[] = [];
	const cli = pair(controlSocket(paths), {
		ask: async () => {
			await requested;
			if (!answers.length) answers.push(...typed(code));
			return answers.shift() ?? "";
		},
		say: (l) => said.push(l),
	});
	// Wait until the window is open before the browser asks.
	await waitFor(
		() => said.some((l) => l.startsWith("Runner")),
		"pairing window open",
	);
	const p = await d.pair("test-phone", "nova");
	code = p.code;
	if (meanwhile) {
		await waitFor(
			() => said.some((l) => l.startsWith("Pairing request")),
			"pairing request shown",
		);
		await meanwhile();
	}
	started();
	const [ok, pinned] = await Promise.allSettled([cli, p.done]);
	return { cli: ok, done: pinned, said };
}

/** Starts a planner for `repo`; resolves with its id, init argv/cwd and FOX_ env. */
async function startPlanner(repo: string) {
	const ack = await device.command("session.create", {
		cwd: repo,
		prompt: "let us plan dark mode",
		planner: true,
	});
	assert.equal(ack.ok, true, ack.error ?? "");
	const { sessionId } = ack.result as { sessionId: string };
	const init = await sessionInit(device, sessionId);
	return { sessionId, ...init, env: init.foxEnv };
}

/** A runner on the shared paths and hub (the first one, and restarts); `extra` overrides its options. */
function makeRunner(extra: Partial<RunnerOptions> = {}) {
	return new Runner({
		home: homeIn(tmp),
		paths,
		hubUrl: `${base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt({ common_name: CN }, "aud-runner"),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		// The named repos only: the temp repos tests list for the hub (name =
		// their path) are tried as they are, without the self-check, which
		// wants fox-sync on a listed repo (FOX-59) and most of them have none.
		repos: REPOS,
		log: (m) => runnerLog.push(m),
		replacedDelayMs: 100,
		slashProbeTimeoutMs: 1500,
		// Resumes and resets are seen on the next look (FOX-81): look often.
		quotaRerunMs: 200,
		...extra,
	});
}

/** The hub's SQLite written behind its back, as a compromised Rho could. */
function tamper(id: number, f: (t: Ticket) => void) {
	tamperTicket(dbPath, id, f);
}

/** 核准 as the web does it: the paired device signs, the hub stores. */
async function approve(id: number, opts?: { prompt?: string }) {
	const t = tickets.get(id) as Ticket;
	return tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await device.authorize(t, opts),
	);
}

/** Sessions ever created (a dir is made before claude spawns). */
async function sessionCount() {
	const { readdir } = await import("node:fs/promises");
	return (await readdir(join(paths.stateDir, "sessions")).catch(() => []))
		.length;
}

/** First user message (the brief) a session's claude got. */
async function firstUserOf(sessionId: string) {
	return waitFor(async () => {
		const h = await device.request<SessionHistory, "session.history">(
			"session.history",
			{ sessionId, fromSeq: 0 },
		);
		const u = h.events.find(
			(e) => (e.event as { type: string }).type === "user",
		)?.event as { message: { content: { text: string }[] } } | undefined;
		return u?.message.content[0].text;
	}, `first user message of ${sessionId}`);
}

/** The system prompt a claude process was given (--append-system-prompt). */
const systemPrompt = (argv: string[]) =>
	argv[argv.indexOf("--append-system-prompt") + 1];

async function setAutoStart(on: boolean) {
	const ack = await device.command(
		"runner.autostart",
		{ on },
		undefined,
		"nova",
	);
	assert.equal(ack.ok, true, ack.error ?? "");
	await waitFor(
		() => device.runner("nova")?.autoStart === on,
		`auto-start ${on}`,
	);
}

const runners = new RunnerStore(":memory:");
// Room for the manual starts these tests make (#54 gates them too); the
// scheduler's describe runs one at a time (limit 1) as it was written for.
// e2e-capacity.test.ts tests the limits.
const ROOMY = { nova: 5, rho: 1 };
runners.setLimits(ROOMY);

/**
 * Before each group of ticket tests: tickets an earlier group left running,
 * ready or blocked are cancelled, so they neither count against NOVA's
 * limit or the 5h estimate (#54) here nor get auto-started meanwhile (with
 * room on NOVA the scheduler no longer waits for nothing to run).
 */
function freeNova() {
	for (const t of tickets.list())
		if (["running", "ready", "blocked"].includes(t.status))
			tickets.setStatusByUser(t.id, "cancelled");
}

/**
 * freeNova, and auto-start off: these groups start their tickets by hand,
 * and with room on NOVA the scheduler would race them for each approved
 * ticket (#54). The scheduler's group turns it back on.
 */
async function quietNova() {
	freeNova();
	await setAutoStart(false);
}
let web: Awaited<ReturnType<typeof webDirs>>;
/** The 工單 tab's page, paired with the runner on first use. */
const ticketsPage = pairedPage(
	() => base.replace(/^ws:/, "http:"),
	ownerHeaders,
	() => controlSocket(paths),
);

before(async () => {
	web = await webDirs();
	await buildWeb(web);
	const hub = await startHub({
		web,
		tickets,
		runners,
		repos: testRepos,
		scheduleMs: 100,
	});
	({ server, relay, base, made } = hub);

	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-"));
	paths = { configDir: join(tmp, "config"), stateDir: join(tmp, "state") };
	// Approved in /admin once (FOX-22); every runner here shares this key.
	const key = await loadOrCreateRunnerKey(paths.configDir);
	runners.add(key.pub, "NOVA", "nova");
	runner = makeRunner();
	await runner.start();
});

after(async () => {
	await closeBrowser();
	device?.close();
	await runner.stop();
	made.close();
	server.close();
	// A fake claude may still be writing its session's files: retry.
	await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
	named.remove();
	await rm(web.distDir, { recursive: true, force: true });
	await rm(dbDir, { recursive: true, force: true });
});

/** e2e-main/*.ts by file name; with E2E_ONLY only those whose name has it. */
const MODULES = new URL("./e2e-main/", import.meta.url);
const only = process.env.E2E_ONLY;
// Every file, selected or not: e2e-main/ holds modules only.
const files = readdirSync(MODULES)
	.filter((f) => f.endsWith(".ts"))
	.sort();
const loaded = await Promise.all(
	files.map((f) => import(new URL(f, MODULES).href)),
);
const notModules = files.filter(
	(_, i) => typeof loaded[i].register !== "function",
);
if (notModules.length)
	throw new Error(
		`runner/test/e2e-main/ holds only modules (export register(ctx)); put shared helpers in runner/test/fixtures/: ${notModules.join(", ")}`,
	);
const modules: { register: (ctx: MainCtx) => void }[] = loaded.filter(
	(_, i) => !only || files[i].includes(only),
);

/** What the modules get: the set-up's live values through getters. */
const ctx: MainCtx = {
	get device() {
		return device;
	},
	get runner() {
		return runner;
	},
	set runner(next) {
		runner = next;
	},
	get tmp() {
		return tmp;
	},
	get paths() {
		return paths;
	},
	get base() {
		return base;
	},
	get relay() {
		return relay;
	},
	get web() {
		return web;
	},
	tickets,
	runners,
	dbPath,
	named,
	REPOS,
	testRepos,
	OTHER,
	NOVA_NAME,
	OTHER_NAME,
	runnerLog,
	NO_SESSION,
	FAKE,
	CN,
	ROOMY,
	ticketsPage,
	listed,
	connectDevice: (key, runnerPub) => connectDevice(base, key, runnerPub),
	pairWith,
	restartTo: async (next, d) => {
		runner = await restartTo(runner, next, d);
	},
	startPlanner,
	makeRunner,
	tamper,
	approve,
	sessionCount,
	firstUserOf,
	systemPrompt,
	setAutoStart,
	freeNova,
	quietNova,
};

describe("runner ⇄ hub ⇄ device", () => {
	test("hub shows the runner online with its key", async () => {
		device = await ctx.connectDevice(await generateSigningKey());
		assert.equal(device.runner("nova")?.runnerPub, runner.pub);
	});

	test("unpaired device: commands are refused", async () => {
		// Pinned out of band, only so it can read the (signed) refusal.
		const stranger = await ctx.connectDevice(
			await generateSigningKey(),
			runner.pub,
		);
		try {
			const ack = await stranger.command("session.create", {
				cwd: tmp,
				prompt: "hi",
			});
			assert.deepEqual(ack, { re: ack.re, ok: false, error: "unknown-key" });
		} finally {
			stranger.close();
		}
	});

	test("a device that pinned another key for the runner drops its messages and sends it nothing", async () => {
		// FOX-106: every runner's key is pinned on first sight; one pinned
		// before that differs is not trusted.
		const other = await generateSigningKey();
		const d = await ctx.connectDevice(await generateSigningKey(), other.pub);
		try {
			assert.equal(d.keyMismatch("nova"), true);
			const ack = await d.command("session.list", {}, 2000, "nova");
			assert.equal(ack.ok, false);
			assert.match(ack.error ?? "", /differs from the one remembered/);
		} finally {
			d.close();
		}
	});

	test("pair.request with no pairing window is refused", async () => {
		const { done } = await device.pair("phone", "nova");
		await assert.rejects(done, /not pairing/);
	});

	test("three wrong codes close the window", async () => {
		const r = await pairWith(device, () => [
			"AAAAAAAA",
			"BBBBBBBB",
			"CCCCCCCC",
		]);
		assert.equal(r.cli.status === "fulfilled" && r.cli.value, false);
		assert.equal(r.done.status, "rejected");
		assert.match(
			String((r.done as PromiseRejectedResult).reason),
			/wrong code/,
		);
	});

	test("a second request while one waits for its code is refused", async () => {
		const other = await ctx.connectDevice(
			await generateSigningKey({ extractable: false }),
		);
		let second: Promise<unknown> | undefined;
		const r = await pairWith(
			device,
			() => ["AAAAAAAA", "BBBBBBBB", "CCCCCCCC"],
			async () => {
				second = (await other.pair("intruder", "nova")).done;
				await assert.rejects(second, /another device is pairing/);
			},
		);
		other.close();
		// The first request was not replaced: it got its own three tries.
		assert.match(
			String((r.done as PromiseRejectedResult).reason),
			/wrong code/,
		);
		assert.equal(
			r.said.filter((l) => l.startsWith("Pairing request")).length,
			1,
		);
	});

	test("right code pairs and pins the runner key", async () => {
		const r = await pairWith(device, (code) => [
			"ZZZZZZZZ",
			`${code.slice(0, 4).toLowerCase()}-${code.slice(4)}`,
		]);
		assert.deepEqual(r.cli, { status: "fulfilled", value: true });
		assert.deepEqual(r.done, { status: "fulfilled", value: runner.pub });
		assert.equal(device.trusted("nova"), true);
		assert.ok(device.pins.some((p) => p.pub === runner.pub));
		const saved = JSON.parse(
			await readFile(join(paths.configDir, "devices.json"), "utf8"),
		);
		assert.equal(saved[0].kid, device.key.kid);
		assert.equal(
			(await stat(join(paths.configDir, "devices.json"))).mode & 0o777,
			0o600,
		);
		assert.equal(
			(await stat(join(paths.configDir, "runner-key.json"))).mode & 0o777,
			0o600,
		);
	});

	test("auto-start is on by default; a signed command pauses it (for the hand-driven ticket tests below) [FOX-4 AC13]", async () => {
		await waitFor(
			() => device.runner("nova")?.autoStart !== undefined,
			"runner status",
		);
		assert.equal(device.runner("nova")?.autoStart, true);
		await setAutoStart(false);
		assert.equal(runner.autoStart, false);
	});

	for (const m of modules) m.register(ctx);
});
