/**
 * FOX-56 end to end: the Rho takes a ticket without ranOn only once the
 * runner before it in the order has been offline for OFFLINE_GRACE_MS (the
 * real 30 minutes, on a hub clock the test moves), and every runner's gate
 * uses the account's latest quota windows. Each test starts its own hub
 * (so "the hub just started" is real) with a NOVA and a Rho runner (fake
 * claude), a listed repo with a Rho clone and quota.json written before a
 * runner starts. The 工單 tab's Rho line is checked in headless Chromium.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	OFFLINE_GRACE_MS,
	type Repo,
	type RunnerId,
	type SigningKey,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import type { Page } from "playwright";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import { buildWeb, closeBrowser, webDirs } from "./fixtures/browser.ts";
import { startHub } from "./fixtures/hub.ts";
import { pairedPage, runnerRows } from "./fixtures/tickets-ui.ts";
import { git, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const MIN = 60_000;

/** `f` stays true for `ms` (the scheduler ticks every 100ms). */
async function holds(
	f: () => boolean | Promise<boolean>,
	what: string,
	ms = 800,
) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(20))
		assert.ok(await f(), what);
}

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "runner.access" },
		"aud-runner",
	),
});

/** How far the hub's clock is ahead of the real one. */
let skew = 0;
const hubNow = () => Date.now() + skew;

let tmp: string;
let repo: string;
let repos: Repo[];
let deviceKey: SigningKey;
let web: Awaited<ReturnType<typeof webDirs>>;

/** One test's world: a fresh hub, and runners started or stopped by the test. */
interface World {
	http: string;
	relay: Relay;
	tickets: TicketStore;
	paths: Record<RunnerId, RunnerPaths>;
	live: Partial<Record<RunnerId, Runner>>;
	close(): Promise<void>;
}
let world: World | undefined;
let n = 0;

/** A 5-hour window for quota.json (runner clock = the real one). */
const fiveHour = (utilization: number, resetsAt: number) => ({
	five_hour: { utilization, resetsAt, status: "allowed" },
});

/** Starts a hub whose clock is hubNow. */
async function startWorld(): Promise<World> {
	const dir = join(tmp, `w${++n}`);
	const paths = {
		nova: { configDir: join(dir, "nova-config"), stateDir: join(dir, "nova") },
		rho: { configDir: join(dir, "rho-config"), stateDir: join(dir, "rho") },
	};
	const devices = JSON.stringify([
		{ kid: deviceKey.kid, pub: deviceKey.pub, name: "phone", pairedAt: "x" },
	]);
	const runners = new RunnerStore(join(dir, "hub.db"));
	for (const role of ["nova", "rho"] as const) {
		const p = paths[role];
		await mkdir(p.configDir, { recursive: true, mode: 0o700 });
		await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
		await writeFile(join(p.configDir, "devices.json"), devices, {
			mode: 0o600,
		});
		runners.add(
			(await loadOrCreateRunnerKey(p.configDir)).pub,
			role === "rho" ? "Rho" : "NOVA",
			role,
		);
	}
	const tickets = new TicketStore(join(dir, "hub.db"), undefined, repos);
	const hub = await startHub({
		web,
		tickets,
		runners,
		repos,
		scheduleMs: 100,
		now: hubNow,
	});
	const { server, made } = hub;
	const http = hub.http;
	const w: World = {
		http,
		relay: hub.relay,
		tickets,
		paths,
		live: {},
		close: async () => {
			for (const r of Object.values(w.live)) await r?.stop();
			w.live = {};
			made.close();
			server.close();
		},
	};
	return w;
}

/** This test's world (afterEach closes it). */
async function freshWorld(): Promise<World> {
	world = await startWorld();
	return world;
}

/** Writes the runner's quota.json (before it starts). */
async function quotaFile(
	w: World,
	role: RunnerId,
	windows: Record<string, unknown>,
) {
	await writeFile(
		join(w.paths[role].stateDir, "quota.json"),
		JSON.stringify({ windows, resumes: [], observedAt: Date.now() }),
		{ mode: 0o600 },
	);
}

/** Starts that runner and waits until it holds its slot and reported. */
async function up(w: World, role: RunnerId) {
	const r = new Runner({
		paths: w.paths[role],
		repos,
		home: join(tmp, role),
		hubUrl: `${w.http.replace(/^http:/, "ws:")}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m) => {
			if (process.env.FOX_E2E_LOG) console.error(`[${role}] ${m}`);
		},
		selfCheckIntervalMs: 150,
	});
	await r.start();
	w.live[role] = r;
	await waitFor(
		() => w.relay.runnerState(role).autoStart === true,
		`${role} online and reported`,
	);
}

/** Stops that runner and waits until the hub saw it go. */
async function down(w: World, role: RunnerId) {
	await w.live[role]?.stop();
	delete w.live[role];
	await waitFor(() => !w.relay.runnerState(role).online, `${role} offline`);
}

/** A ticket on the listed repo, approved with a grant both runners trust. */
async function readyTicket(w: World, title: string): Promise<number> {
	const id = w.tickets.create(
		{
			title,
			repo: "fox",
			story: `身為擁有者，我想要${title}。`,
			acceptance: ["照做"],
		},
		"user",
	).id;
	const t = w.tickets.get(id) as Ticket;
	w.tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await signAuthorization(deviceKey, t),
	);
	return id;
}

const stillReady = (w: World, id: number) => {
	const t = w.tickets.get(id) as Ticket;
	return t.status === "ready" && t.ranOn === undefined;
};

/** Session dirs the runner ever made. */
const sessionsOn = async (w: World, role: RunnerId) =>
	(await readdir(join(w.paths[role].stateDir, "sessions")).catch(() => []))
		.length;

const runsOn = (w: World, id: number, role: RunnerId) =>
	waitFor(() => {
		const t = w.tickets.get(id) as Ticket;
		return t.status === "running" && t.ranOn === role;
	}, `ticket ${id} running on ${role}`);

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-standby-"));
	repo = join(tmp, "nova", "work", "fox");
	const rhoClone = join(tmp, "rho", "work", "fox");
	await mkdir(repo, { recursive: true });
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.email", "t@example.invalid");
	git(repo, "config", "user.name", "t");
	await writeFile(join(repo, "a.txt"), "a\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "init");
	execFileSync("git", ["clone", "-q", "-o", "fox-sync", repo, rhoClone]);
	// Each runner's self-check wants its clone with fox-sync (FOX-59).
	git(repo, "remote", "add", "fox-sync", repo);
	// One list entry, under each runner's home (tmp/nova, tmp/rho).
	repos = [{ name: "fox", path: "work/fox" }];
	deviceKey = await generateSigningKey();
	web = await webDirs();
	await buildWeb(web);
});

afterEach(async () => {
	await world?.close();
	world = undefined;
	skew = 0;
});

after(async () => {
	await closeBrowser();
	if (!process.env.FOX_KEEP) await rm(tmp, { recursive: true, force: true });
	await rm(web.distDir, { recursive: true, force: true });
});

describe("the Rho waits out NOVA's grace and the account's quota (FOX-56)", () => {
	test("NOVA's gate shut, a 6-second deploy restart: nothing goes to the Rho, during or after [FOX-56 AC1]", async () => {
		const w = await freshWorld();
		await quotaFile(w, "nova", fiveHour(0.91, Date.now() + 2 * 3600_000));
		await up(w, "nova");
		await up(w, "rho");
		assert.equal(w.relay.runnerState("nova").quota?.ok, false);
		const id = await readyTicket(w, "部署重啟中");
		await holds(() => stillReady(w, id), "stays ready, NOVA's gate shut");
		await down(w, "nova");
		await holds(
			() => stillReady(w, id),
			"stays ready while NOVA is away",
			6000,
		);
		await up(w, "nova");
		await holds(() => stillReady(w, id), "stays ready once NOVA is back");
		assert.equal(await sessionsOn(w, "rho"), 0, "the Rho started nothing");
	});

	test("NOVA offline under 30 minutes: nothing starts; at 30 minutes the Rho takes it [FOX-56 AC2]", async () => {
		const w = await freshWorld();
		await up(w, "nova");
		await up(w, "rho");
		await down(w, "nova");
		const id = await readyTicket(w, "NOVA 關機了");
		await holds(() => stillReady(w, id), "just went offline: waits");
		skew += OFFLINE_GRACE_MS - MIN;
		await holds(() => stillReady(w, id), "29 minutes: still waits");
		assert.equal(await sessionsOn(w, "rho"), 0);
		skew += MIN;
		await runsOn(w, id, "rho");
	});

	test("NOVA's 5h at 0.9 outlives it: the Rho's older 0.1 does not open its gate until that reset [FOX-56 AC3]", async () => {
		const w = await freshWorld();
		const resetsAt = Date.now() + 3 * 3600_000;
		await quotaFile(w, "nova", fiveHour(0.9, resetsAt));
		await quotaFile(w, "rho", fiveHour(0.1, resetsAt));
		await up(w, "nova");
		await up(w, "rho");
		assert.equal(w.relay.runnerState("rho").quota?.ok, true, "its own: open");
		await down(w, "nova");
		skew += OFFLINE_GRACE_MS + MIN;
		const id = await readyTicket(w, "Rho 接手但額度滿");
		await holds(() => stillReady(w, id), "the account's 0.9 holds the Rho");
		const rho = w.relay.schedulingState("rho").quota;
		assert.equal(rho?.ok, false);
		assert.equal(rho?.windows?.five_hour?.utilization, 0.9);
		assert.equal(await sessionsOn(w, "rho"), 0);
		skew = resetsAt - Date.now() + MIN;
		await runsOn(w, id, "rho");
	});

	test("a hub just started, the Rho connected and NOVA not yet: the Rho waits, NOVA takes it once it connects [FOX-56 AC4]", async () => {
		const w = await freshWorld();
		await up(w, "rho");
		const id = await readyTicket(w, "hub 剛重啟");
		await holds(() => stillReady(w, id), "NOVA not connected: waits");
		skew += OFFLINE_GRACE_MS - MIN;
		await holds(() => stillReady(w, id), "29 minutes after the hub started");
		await up(w, "nova");
		await runsOn(w, id, "nova");
		assert.equal(await sessionsOn(w, "rho"), 0, "the Rho started nothing");
	});

	test("the 工單 tab's Rho line says 待命 with NOVA's offline minutes, and changes without a reload [FOX-56 AC5]", async () => {
		const w = await freshWorld();
		await up(w, "nova");
		await up(w, "rho");
		const a = await pairedPage(
			() => w.http,
			ownerHeaders,
			() => controlSocket(w.paths.nova),
		)();
		const page: Page = a.page;
		try {
			const tickets = async () => {
				await a.refreshHeaders();
				// A new page load: the hub's status frame as of now.
				await page.goto("/admin#/tickets");
				await page.reload();
				await page
					.locator("fox-ticket-list div.autostart[data-runner='rho']")
					.waitFor();
			};
			const rhoLine = async () =>
				(await runnerRows(page)).find((r) => r.rho)?.text ?? "";
			const rhoSays = (re: RegExp, what: string) =>
				waitFor(async () => re.test(await rhoLine()), what).catch(
					async (e: Error) => {
						throw new Error(`${e.message}; the Rho line: ${await rhoLine()}`);
					},
				);

			await tickets();
			await rhoSays(/^Rho: online · auto-start on/, "Rho online, no standby");
			await down(w, "nova");
			skew += 12 * MIN;
			await tickets();
			await rhoSays(
				/^Rho: standby \(NOVA offline 12m, takes over at 30m\)/,
				"standby, 12 minutes",
			);
			await up(w, "nova");
			await rhoSays(/^Rho: online · auto-start on/, "NOVA back: standby gone");

			// The grace runs out with the page left alone.
			await down(w, "nova");
			skew += OFFLINE_GRACE_MS - 3000;
			await tickets();
			await rhoSays(/^Rho: standby \(NOVA offline 29m/, "standby, 29 minutes");
			await rhoSays(/^Rho: online · auto-start on/, "grace over: standby gone");
			assert.deepEqual(a.errors, []);
		} finally {
			await a.context.close();
		}
	});
});
