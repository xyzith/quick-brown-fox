/**
 * The FOX-68 world (moved here from e2e-finish.test.ts for FOX-74): each test
 * its own hub with a NOVA and a Rho runner, each with its own home; the repo
 * list is one entry `work/fox`, cloned under both homes from one bare
 * canonical copy (`fox-sync`) the test owns. Call `finishSetup` in `before`
 * and `finishTeardown` in `afterEach`.
 */
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
	chmod,
	copyFile,
	mkdir,
	mkdtemp,
	readdir,
	rm,
	writeFile,
} from "node:fs/promises";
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
	type TicketOpFrame,
} from "@fox/shared";
import type { Relay } from "../../../hub/src/relay.ts";
import { RunnerStore } from "../../../hub/src/runners.ts";
import { TicketStore } from "../../../hub/src/tickets.ts";
import { DeviceClient } from "../../src/devtools/device.ts";
import type { RunnerPaths } from "../../src/paths.ts";
import { Runner } from "../../src/runner.ts";
import { loadOrCreateRunnerKey } from "../../src/store.ts";
import { jwt, ownerHeaders } from "./access.ts";
import { buildWeb, webDirs } from "./browser.ts";
import { startHub } from "./hub.ts";
import { signedRepo } from "./repos.ts";
import { git, sleep, waitFor } from "./util.ts";

const FAKE = fileURLToPath(new URL("./fake-claude.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const REL = "work/fox";

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "runner.access" },
		"aud-runner",
	),
});

/** The world's repo list (finishWorld sets it; one world at a time). */
let repos: Repo[] = [];
let tmp: string;
let deviceKey: SigningKey;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let world: FinishWorld | undefined;
let n = 0;

type HubOptions = Partial<Parameters<typeof startHub>[0]>;

export interface FinishWorld {
	dir: string;
	http: string;
	/** The canonical copy (bare) every clone's fox-sync points at. */
	up: string;
	relay: Relay;
	tickets: TicketStore;
	runners: RunnerStore;
	/** More createApp options for its hub, e.g. a clock (finishWorld). */
	hub?: HubOptions;
	paths: Record<RunnerId, RunnerPaths>;
	homes: Record<RunnerId, string>;
	/** Each runner's clone of the listed repo. */
	clones: Record<RunnerId, string>;
	live: Partial<Record<RunnerId, Runner>>;
	logs: Record<RunnerId, string[]>;
	/** What the hub says it runs (createApp's hubCommit). */
	hubCommit?: string;
	/** Ticket ops the hub got from runners, in order. */
	ops: { op: string; ticket?: number; from: RunnerId }[];
	device?: DeviceClient;
	/** Runners started as their own process (finishRunnerProcess). */
	procs?: ChildProcess[];
	close(): Promise<void>;
}

/** How to stop each world's current hub (bootHub). */
const hubStops = new WeakMap<FinishWorld, () => void>();

/**
 * The world's hub on `port` (0: any): createApp on its stores, the ops
 * log wired in; sets `w.http` and `w.relay`. Its stop cuts every
 * connection (runners' and pages' sockets too) without waiting.
 */
async function bootHub(w: FinishWorld, port = 0) {
	const hub = await startHub(
		{
			...(web && { web }),
			tickets: w.tickets,
			runners: w.runners,
			repos,
			scheduleMs: 100,
			offlineGraceMs: 0,
			hubCommit: () => w.hubCommit,
			...w.hub,
		},
		port,
	);
	const { server, made } = hub;
	const sockets = new Set<Socket>();
	server.on("connection", (s: Socket) => {
		sockets.add(s);
		s.once("close", () => sockets.delete(s));
	});
	const onTicket = hub.relay.onTicket;
	hub.relay.onTicket = (f: TicketOpFrame, from: RunnerId) => {
		w.ops.push({
			op: f.op,
			...(f.ticket !== undefined && { ticket: f.ticket }),
			from,
		});
		return onTicket?.(f, from);
	};
	w.http = hub.http;
	w.relay = hub.relay;
	hubStops.set(w, () => {
		made.close();
		server.close();
		for (const s of sockets) s.destroy();
	});
}

/**
 * A real hub restart (FOX-96), unlike finishHubRestart's stand-in: the hub
 * stops (every socket cut), then a new one opens the same hub.db on the
 * same port; runners and pages dial in again by themselves. `w.tickets`,
 * `w.runners`, `w.relay` are the new hub's. `down` runs while it is away.
 */
export async function finishHubReboot(
	w: FinishWorld,
	down?: () => Promise<void>,
) {
	const port = Number(new URL(w.http).port);
	hubStops.get(w)?.();
	w.tickets.close();
	w.runners.close();
	await down?.();
	w.runners = new RunnerStore(join(w.dir, "hub.db"));
	w.tickets = new TicketStore(join(w.dir, "hub.db"), undefined, repos);
	for (let i = 0; ; i++)
		try {
			await bootHub(w, port);
			return;
		} catch (e) {
			// The old listener may hold the port a moment longer.
			if (i > 20) throw e;
			await sleep(100);
		}
}

/** `before`: temp dir, Access key, device key; the web build when `web`. */
export async function finishSetup(prefix: string, o: { web?: boolean } = {}) {
	tmp = await mkdtemp(join(tmpdir(), prefix));
	deviceKey = await generateSigningKey();
	if (o.web) {
		web = await webDirs();
		await buildWeb(web);
	}
}

/** `afterEach`: closes the last world. */
export async function finishTeardown() {
	await world?.close();
	world = undefined;
}

/** The device key every world's runners trust (devices.json). */
export const finishDeviceKey = () => deviceKey;

/** A runner's devices.json, paired with these keys. */
export const devicesJson = (keys: SigningKey[]) =>
	JSON.stringify(
		keys.map((k) => ({ kid: k.kid, pub: k.pub, name: "phone", pairedAt: "x" })),
	);

/** A bare canonical copy with one commit on main (plus what `seed` adds). */
async function canonical(dir: string, seed?: (work: string) => Promise<void>) {
	const work = join(dir, "seed");
	await mkdir(work, { recursive: true });
	git(work, "init", "-q", "-b", "main");
	await writeFile(join(work, "a.txt"), "a\n");
	await seed?.(work);
	git(work, "add", ".");
	git(work, "commit", "-qm", "init");
	const up = join(dir, "up.git");
	execFileSync("git", ["clone", "-q", "--bare", work, up]);
	return up;
}

/**
 * `deploy`: the repo's deploy script, signed by the device key as the
 * Repos tab saves it (FOX-128); none = an unsigned repo (nothing deployed).
 */
export async function finishWorld(
	o: {
		seed?: (work: string) => Promise<void>;
		order?: RunnerId[];
		deploy?: string;
		hub?: HubOptions;
	} = {},
): Promise<FinishWorld> {
	repos = [
		o.deploy === undefined
			? { name: "fox", path: REL }
			: await signedRepo(deviceKey, {
					name: "fox",
					path: REL,
					deploy: o.deploy,
				}),
	];
	const dir = join(tmp, `w${++n}`);
	await mkdir(dir, { recursive: true });
	const up = await canonical(dir, o.seed);
	const paths = {
		nova: { configDir: join(dir, "nova-config"), stateDir: join(dir, "nova") },
		rho: { configDir: join(dir, "rho-config"), stateDir: join(dir, "rho") },
	};
	// Short: unix sockets are opened in a sandboxed session's temp dir in
	// there, and node cuts a socket path at 107 characters.
	const homes = { nova: join(dir, "n"), rho: join(dir, "r") };
	const clones = {
		nova: join(homes.nova, REL),
		rho: join(homes.rho, REL),
	};
	const runners = new RunnerStore(join(dir, "hub.db"));
	for (const role of ["nova", "rho"] as const) {
		const p = paths[role];
		await mkdir(p.configDir, { recursive: true, mode: 0o700 });
		await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
		await writeFile(
			join(p.configDir, "devices.json"),
			devicesJson([deviceKey]),
			{ mode: 0o600 },
		);
		runners.add(
			(await loadOrCreateRunnerKey(p.configDir)).pub,
			role === "rho" ? "Rho" : "NOVA",
			role,
		);
		await mkdir(join(homes[role], "work"), { recursive: true });
		execFileSync("git", ["clone", "-q", "-o", "fox-sync", up, clones[role]]);
		git(clones[role], "config", "user.email", "t@example.invalid");
		git(clones[role], "config", "user.name", "t");
	}
	if (o.order) runners.setOrder(o.order);
	const tickets = new TicketStore(join(dir, "hub.db"), undefined, repos);
	const ops: FinishWorld["ops"] = [];
	const w = {
		dir,
		up,
		tickets,
		runners,
		hub: o.hub,
		paths,
		homes,
		clones,
		live: {},
		logs: { nova: [], rho: [] },
		ops,
	} as unknown as FinishWorld;
	await bootHub(w);
	w.close = async () => {
		w.device?.close();
		for (const r of Object.values(w.live)) await r?.stop();
		w.live = {};
		for (const p of w.procs ?? []) p.kill("SIGKILL");
		hubStops.get(w)?.();
	};
	world = w;
	return w;
}

function makeRunner(
	w: FinishWorld,
	role: RunnerId,
	o: Partial<ConstructorParameters<typeof Runner>[0]> = {},
) {
	return new Runner({
		paths: w.paths[role],
		repos,
		home: w.homes[role],
		hubUrl: `${w.http.replace(/^http:/, "ws:")}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m) => {
			w.logs[role].push(m);
			if (process.env.FOX_E2E_LOG) console.error(`[${role}] ${m}`);
		},
		selfCheckIntervalMs: 150,
		quotaProbeIdleMs: 3_600_000,
		...o,
	});
}

export async function finishRunner(
	w: FinishWorld,
	role: RunnerId,
	o: Partial<ConstructorParameters<typeof Runner>[0]> = {},
) {
	const r = makeRunner(w, role, o);
	await r.start();
	w.live[role] = r;
	await waitFor(
		() => w.relay.runnerState(role).autoStart !== undefined,
		`${role} online and reported`,
	);
	return r;
}

const PROC = fileURLToPath(new URL("./runner-proc.mjs", import.meta.url));

/**
 * A runner as a process of its own (fixtures/runner-proc.mjs, the same
 * options finishRunner gives), so a test can kill it outright
 * (`proc.kill("SIGKILL")`): what it started (a deploy) lives on, nothing
 * of it is left in this process. Resolves once the hub has it online; the
 * caller kills it when its world closes (`started` gets it at once).
 * `env`: its whole env, instead of this process's.
 */
export async function runnerProcess(
	w: Pick<FinishWorld, "http" | "relay">,
	o: {
		role: RunnerId;
		paths: RunnerPaths;
		home: string;
		repos?: typeof repos;
		/** Fake claude's own options. */
		fakeArgs?: string[];
	},
	started: (proc: ChildProcess) => void,
	env: NodeJS.ProcessEnv = process.env,
) {
	const proc = spawn(process.execPath, ["--import", "tsx", PROC], {
		cwd: join(ROOT, "runner"),
		env: {
			...env,
			FOX_RUNNER_PROC: JSON.stringify({
				...o,
				hubUrl: `${w.http.replace(/^http:/, "ws:")}/runner/ws`,
				headers: await runnerHeaders(),
				fake: FAKE,
			}),
		},
		stdio: ["ignore", "ignore", "pipe"],
	});
	started(proc);
	let err = "";
	proc.stderr?.on("data", (b: Buffer) => {
		err = (err + b.toString()).slice(-4000);
		if (process.env.FOX_E2E_LOG) process.stderr.write(b);
	});
	await waitFor(
		() => {
			if (proc.exitCode !== null)
				throw new Error(`runner process exited: ${err}`);
			return w.relay.runnerState(o.role).autoStart !== undefined;
		},
		`${o.role} (own process) online and reported`,
		30_000,
	);
	return proc;
}

/** `role`'s runner as a process of its own; the world's close kills it. */
export const finishRunnerProcess = (w: FinishWorld, role: RunnerId) =>
	runnerProcess(
		w,
		{ role, repos, paths: w.paths[role], home: w.homes[role] },
		(proc) => {
			w.procs = [...(w.procs ?? []), proc];
		},
	);

export async function finishDevice(w: FinishWorld) {
	const d = await DeviceClient.connect(
		`${w.http.replace(/^http:/, "ws:")}/admin/ws`,
		await ownerHeaders(),
		deviceKey,
		[
			{
				id: "nova",
				pub: (await loadOrCreateRunnerKey(w.paths.nova.configDir)).pub,
			},
		],
	);
	w.device = d;
	return d;
}

export const finishTicket = (w: FinishWorld, id: number) =>
	w.tickets.get(id) as Ticket;
/** Ticket `id` is done; else the error carries its last events. */
export const finishDone = (w: FinishWorld, id: number, ms = 20_000) =>
	waitFor(
		() => finishTicket(w, id).status === "done",
		`ticket ${id} done`,
		ms,
	).catch((e: Error) => {
		const last = w.tickets
			.events(id)
			.slice(-3)
			.map((x) => x.text)
			.join(" | ");
		throw new Error(`${e.message}; last events: ${last}`);
	});

/**
 * A ready ticket on the listed repo (kind `o.kind`, default feature), approved by the device
 * (`o.prompt`: with this note).
 */
export async function finishReady(
	w: FinishWorld,
	title: string,
	o: { kind?: TicketKind; prompt?: string } = {},
): Promise<number> {
	const id = w.tickets.create(
		{
			title,
			repo: "fox",
			story: `身為擁有者，我想要${title}。`,
			acceptance: ["照做"],
			...(o.kind && { kind: o.kind }),
		},
		"user",
	).id;
	w.tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await signAuthorization(deviceKey, finishTicket(w, id), o),
	);
	return id;
}

/**
 * A ticket that ran on `role` and was handed in, as that runner's hand-in
 * leaves it: a branch off fox-sync's main with one commit writing `file`,
 * pushed to fox-sync, the hub holding its delivery. No claude session.
 * Its description is `title`, so the squash is `feat: <title>`.
 * `text` null: the commit deletes `file` (a file or a folder) instead.
 */
export async function finishHandIn(
	w: FinishWorld,
	role: RunnerId,
	title: string,
	file: string,
	text: string | null,
) {
	const id = await finishReady(w, title);
	const sid = `${role}-hand-${id}`;
	w.tickets.start(id, sid, role);
	const dir = w.clones[role];
	const branch = `fox/hand-${id}`;
	git(dir, "fetch", "-q", "fox-sync");
	git(dir, "branch", "-q", branch, "fox-sync/main");
	const wt = join(w.dir, `wt-${id}`);
	git(dir, "worktree", "add", "-q", wt, branch);
	if (text === null) await rm(join(wt, file), { recursive: true });
	else await writeFile(join(wt, file), text);
	git(wt, "add", ".");
	git(wt, "commit", "-qm", `${title}: ${file}`);
	const head = git(wt, "rev-parse", "HEAD");
	git(wt, "push", "-q", "fox-sync", `+${branch}:${branch}`);
	git(dir, "worktree", "remove", "--force", wt);
	w.tickets.sessionOp(id, sid, "status", {
		status: "review",
		subject: title,
		branch,
		head,
	});
	return { id, branch, head };
}

/**
 * A runner checkout of its own for `role` (the `app` option): a clone of
 * fox-sync at `at`, node_modules installed.
 */
export async function finishAppClone(
	w: FinishWorld,
	role: RunnerId,
	at: string,
) {
	const dir = join(w.homes[role], "app");
	execFileSync("git", ["clone", "-q", "-o", "fox-sync", w.up, dir]);
	git(dir, "reset", "-q", "--hard", at);
	await mkdir(join(dir, "node_modules"));
	return dir;
}

/** Another 驗收 moved fox-sync's main: one commit writing `file`. */
export async function finishMoveMain(
	w: FinishWorld,
	file: string,
	text: string,
) {
	const work = join(w.dir, `mover-${Date.now()}`);
	execFileSync("git", ["clone", "-q", w.up, work]);
	await writeFile(join(work, file), text);
	git(work, "add", ".");
	git(work, "commit", "-qm", `main: ${file}`);
	git(work, "push", "-q", "origin", "main");
	return git(work, "rev-parse", "HEAD");
}

export const finishUpMain = (w: FinishWorld) => git(w.up, "rev-parse", "main");

/**
 * Standing in for a hub restart (on the commit `w.hubCommit` says now): the
 * runner's connection is cut (撤銷 and approved again) and it dials in again.
 */
export async function finishHubRestart(
	w: FinishWorld,
	runner: Runner,
	role: RunnerId,
) {
	const res = await fetch(
		`${w.http}/admin/api/runners/${encodeURIComponent(runner.pub)}`,
		{
			method: "DELETE",
			headers: { ...(await ownerHeaders()), "X-Fox": "1" },
		},
	);
	assert.equal(res.status, 200, await res.text());
	w.runners.add(runner.pub, role === "rho" ? "Rho" : "NOVA", role);
}

/** `f` stays true for `ms`. */
export async function finishHolds(
	f: () => boolean | Promise<boolean>,
	what: string,
	ms = 800,
) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(30))
		assert.ok(await f(), what);
}

/** A `seed` for finishWorld: the repo's real deploy scripts, as committed on this branch. */
export async function finishSeedDeploy(work: string) {
	const files = [
		...(await readdir(join(ROOT, "deploy"))).map((f) => `deploy/${f}`),
		"runner/deploy/fox-runner.service",
	];
	for (const f of files) {
		await mkdir(join(work, f, ".."), { recursive: true });
		await copyFile(join(ROOT, f), join(work, f));
	}
	await writeFile(join(work, ".gitignore"), "node_modules\n");
	await writeFile(join(work, "package-lock.json"), "{}\n");
}

export interface FinishHost {
	/** The hub's checkout under the home (deploy.sh's workspace/fox). */
	hubDir: string;
	/** Every stubbed command, one line per call. */
	calls: string;
	/** What to set in process.env while the deploy may run. */
	env: Record<string, string>;
}

/**
 * The hub's host is `role`'s machine (DEPLOY_HOST=local in `deployEnv`):
 * the hub checkout at `<home>/workspace/fox` (a clone with fox-sync,
 * node_modules in), its env file, its runner state dir, and logging stubs
 * for what deploy.sh would run for real (ssh and scp fail).
 */
export async function finishHubHost(
	w: FinishWorld,
	role: RunnerId,
	deployEnv: string,
): Promise<FinishHost> {
	const home = w.homes[role];
	const hubDir = join(home, "workspace/fox");
	execFileSync("git", ["clone", "-q", "-o", "fox-sync", w.up, hubDir]);
	await mkdir(join(hubDir, "node_modules"));
	await mkdir(join(home, ".config"), { recursive: true });
	await writeFile(join(home, ".config/fox.env"), "", { mode: 0o600 });
	await mkdir(join(home, ".local/state/fox-runner"), { recursive: true });
	const bin = join(w.dir, "bin");
	const calls = join(w.dir, "calls.log");
	await mkdir(bin);
	const stub = async (name: string, body = "exit 0") => {
		await writeFile(
			join(bin, name),
			`#!/usr/bin/env bash\necho "${name} $*" >> ${JSON.stringify(calls)}\n${body}\n`,
		);
		await chmod(join(bin, name), 0o755);
	};
	await stub("ssh", "exit 255");
	await stub("scp", "exit 1");
	await stub("sudo");
	await stub("systemctl", '[[ "$1" == is-active ]] && echo active\nexit 0');
	await stub("loginctl", "echo yes");
	await stub("npm");
	// deploy.sh takes npm from the dir of the host's node.
	await writeFile(
		join(bin, "node"),
		`#!/bin/sh\nexec "${process.execPath}" "$@"\n`,
	);
	await chmod(join(bin, "node"), 0o755);
	await stub("sleep");
	const envFile = join(w.dir, "deploy.env");
	await writeFile(envFile, deployEnv);
	return {
		hubDir,
		calls,
		env: {
			HOME: home,
			PATH: `${bin}:${process.env.PATH}`,
			FOX_DEPLOY_ENV: envFile,
		},
	};
}

/** Runs `f` with `env` set in process.env (the runner's deploy inherits it). */
export async function finishWithEnv<T>(
	env: Record<string, string>,
	f: () => Promise<T>,
) {
	const saved = { ...process.env };
	Object.assign(process.env, env);
	try {
		return await f();
	} finally {
		for (const k of Object.keys(process.env))
			if (!(k in saved)) delete process.env[k];
		Object.assign(process.env, saved);
	}
}

/**
 * The owner sends the handed-in ticket back and its session hands in again,
 * with a commit more writing `file`; the new head.
 */
export async function finishHandInAgain(
	w: FinishWorld,
	role: RunnerId,
	t: { id: number; branch: string },
	file: string,
) {
	const grant = await signAuthorization(deviceKey, finishTicket(w, t.id), {});
	w.tickets.setStatusByUser(t.id, "ready", undefined, grant);
	const sid = `${role}-hand-${t.id}`;
	w.tickets.start(t.id, sid, role);
	const wt = join(w.dir, `wt-again-${t.id}`);
	const dir = w.clones[role];
	git(dir, "worktree", "add", "-q", wt, t.branch);
	await writeFile(join(wt, file), `${file}\n`);
	git(wt, "add", ".");
	git(wt, "commit", "-qm", `again: ${file}`);
	const head = git(wt, "rev-parse", "HEAD");
	git(wt, "push", "-q", "fox-sync", `+${t.branch}:${t.branch}`);
	git(dir, "worktree", "remove", "--force", wt);
	const { branch } = t;
	w.tickets.sessionOp(t.id, sid, "status", {
		status: "review",
		subject: finishTicket(w, t.id).title,
		branch,
		head,
	});
	return head;
}
