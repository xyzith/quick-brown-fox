/**
 * The FOX-128 world: repo settings live in hub.db (`RepoStore`), signed by
 * the owner's device, pushed by the hub to its runners. Each test its own
 * hub (hub.db file in its own dir) with one runner `nova` (own home,
 * config and state dirs, devices.json trusting the test device) that is
 * given no repo list: it gets the hub's. One bare canonical copy (`up`)
 * the test owns is every signed repo's git URL. Call `repoSetup` in
 * `before` and `repoTeardown` in `afterEach`.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
	type SigningKey,
	signAuthorization,
	signRepoConfig,
	type Ticket,
} from "@fox/shared";
import type { Page } from "playwright";
import { ConceptStore } from "../../../hub/src/concepts.ts";
import { DailyStore } from "../../../hub/src/daily.ts";
import { migrateHub } from "../../../hub/src/migrate.ts";
import { HUB_MIGRATIONS } from "../../../hub/src/migrations.ts";
import type { Relay } from "../../../hub/src/relay.ts";
import { RepoStore } from "../../../hub/src/repos.ts";
import { RunnerStore } from "../../../hub/src/runners.ts";
import { TicketStore } from "../../../hub/src/tickets.ts";
import { DeviceClient } from "../../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../../src/paths.ts";
import { Runner } from "../../src/runner.ts";
import { loadOrCreateRunnerKey } from "../../src/store.ts";
import { ticketCall } from "../../src/worker-cli.ts";
import { jwt, ownerHeaders } from "./access.ts";
import { buildWeb, openAdmin, pairInPage, webDirs } from "./browser.ts";
import { finishWithEnv } from "./finish-world.ts";
import { startHub } from "./hub.ts";
import { ticketRunning } from "./ticket-running.ts";
import { git, sleep, waitFor } from "./util.ts";

const FAKE = fileURLToPath(new URL("./fake-claude.mjs", import.meta.url));

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "runner.access" },
		"aud-runner",
	),
});

let tmp: string;
let deviceKey: SigningKey;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let world: RepoWorld | undefined;
let n = 0;

/** The device key every world's runner trusts (devices.json). */
export const repoDeviceKey = () => deviceKey;

/** A repo as GET /admin/api/repos lists it. */
export interface ListedRepo {
	name: string;
	path: string;
	url?: string;
	deploy?: string;
	signed: boolean;
	deployOn?: string;
	config?: unknown;
}

type HubOptions = Partial<Parameters<typeof startHub>[0]>;

export interface RepoWorld {
	dir: string;
	hub?: HubOptions;
	db: string;
	http: string;
	/** The bare canonical copy (git URL of the signed repos). */
	up: string;
	relay: Relay;
	repos: RepoStore;
	tickets: TicketStore;
	runners: RunnerStore;
	/** In hub.db, as in the real hub: kept over `repoReboot`. */
	concepts: ConceptStore;
	/** The daily tests' records, in hub.db too (FOX-245). */
	daily: DailyStore;
	paths: RunnerPaths;
	/** The runner's home (repo paths are under it). */
	home: string;
	logs: string[];
	runner?: Runner;
	device?: DeviceClient;
	close(): Promise<void>;
}

const hubStops = new WeakMap<RepoWorld, () => void>();

/** `before`: temp dir, device key; the web build when `web`. */
export async function repoSetup(prefix: string, o: { web?: boolean } = {}) {
	tmp = await mkdtemp(join(tmpdir(), prefix));
	deviceKey = await generateSigningKey();
	if (o.web) {
		web = await webDirs();
		await buildWeb(web);
	}
}

/** `afterEach`: closes the last world. */
export async function repoTeardown() {
	await world?.close();
	world = undefined;
}

async function bootHub(w: RepoWorld, port = 0) {
	const hub = await startHub(
		{
			...(web && { web }),
			tickets: w.tickets,
			runners: w.runners,
			repos: w.repos,
			concepts: w.concepts,
			daily: w.daily,
			scheduleMs: 100,
			offlineGraceMs: 0,
			...w.hub,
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

/** A clone of `url` at `dir` with remote `fox-sync` (`remote` to name it otherwise). */
export function repoClone(url: string, dir: string, remote = "fox-sync") {
	execFileSync("git", ["clone", "-q", "-o", remote, url, dir]);
	git(dir, "config", "user.email", "t@example.invalid");
	git(dir, "config", "user.name", "t");
}

/**
 * A world. `clone`: the runner already has a clone (fox-sync = up) at
 * these paths under its home. `importJson`: before the hub starts, a
 * repos.json with these entries is imported by the hub migrations the
 * way `startHub` in hub/src/main.ts runs them (stores first), with the
 * runner's home as the hub's home.
 */
export async function repoWorld(
	o: {
		seed?: (work: string) => Promise<void>;
		clone?: string[];
		importJson?: Repo[];
		hub?: HubOptions;
	} = {},
): Promise<RepoWorld> {
	const dir = join(tmp, `w${++n}`);
	await mkdir(dir, { recursive: true });
	const up = await canonical(dir, o.seed);
	const db = join(dir, "hub.db");
	const paths = {
		configDir: join(dir, "nova-config"),
		stateDir: join(dir, "nova"),
	};
	const home = join(dir, "nova-home");
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	await mkdir(join(home, "work"), { recursive: true });
	await writeFile(
		join(paths.configDir, "devices.json"),
		JSON.stringify([
			{ kid: deviceKey.kid, pub: deviceKey.pub, name: "phone", pairedAt: "x" },
		]),
		{ mode: 0o600 },
	);
	for (const p of o.clone ?? []) repoClone(up, join(home, p));
	const runners = new RunnerStore(db);
	runners.add(
		(await loadOrCreateRunnerKey(paths.configDir)).pub,
		"NOVA",
		"nova",
	);
	const repos = new RepoStore(db);
	const tickets = new TicketStore(
		db,
		undefined,
		repos as unknown as readonly Repo[],
	);
	const concepts = new ConceptStore(db);
	const daily = new DailyStore(db);
	if (o.importJson) {
		const file = join(dir, "repos.json");
		await writeFile(file, JSON.stringify(o.importJson));
		await finishWithEnv({ HOME: home, FOX_REPOS: file }, async () => {
			const mdb = new DatabaseSync(db);
			try {
				migrateHub(mdb, HUB_MIGRATIONS, { snapshot: () => {} });
			} finally {
				mdb.close();
			}
		});
	}
	const w = {
		dir,
		hub: o.hub,
		db,
		up,
		repos,
		tickets,
		runners,
		concepts,
		daily,
		paths,
		home,
		logs: [],
	} as unknown as RepoWorld;
	await bootHub(w);
	w.close = async () => {
		w.device?.close();
		await w.runner?.stop();
		w.runner = undefined;
		hubStops.get(w)?.();
	};
	world = w;
	return w;
}

/**
 * A real hub restart on the same hub.db and port: every socket cut, the
 * stores reopened, a new hub listening; the runner and pages dial in again.
 */
export async function repoReboot(w: RepoWorld) {
	const port = Number(new URL(w.http).port);
	hubStops.get(w)?.();
	w.tickets.close();
	w.runners.close();
	w.concepts.close();
	w.daily.close();
	(w.repos as unknown as { close?(): void }).close?.();
	w.runners = new RunnerStore(w.db);
	w.repos = new RepoStore(w.db);
	w.concepts = new ConceptStore(w.db);
	w.daily = new DailyStore(w.db);
	w.tickets = new TicketStore(
		w.db,
		undefined,
		w.repos as unknown as readonly Repo[],
	);
	for (let i = 0; ; i++)
		try {
			await bootHub(w, port);
			return;
		} catch (e) {
			if (i > 20) throw e;
			await sleep(100);
		}
}

/** The world's runner, given no repo list (it takes the hub's), online. */
export async function repoRunner(w: RepoWorld) {
	const r = new Runner({
		paths: w.paths,
		home: w.home,
		hubUrl: `${w.http.replace(/^http:/, "ws:")}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m) => {
			w.logs.push(m);
			if (process.env.FOX_E2E_LOG) console.error(`[nova] ${m}`);
		},
		selfCheckIntervalMs: 150,
		quotaProbeIdleMs: 3_600_000,
	});
	await r.start();
	w.runner = r;
	await waitFor(
		() => w.relay.runnerState("nova").autoStart !== undefined,
		"nova online and reported",
	);
	return r;
}

/** The test device on the world's /admin/ws, NOVA's key pinned. */
export async function repoDevice(w: RepoWorld) {
	const d = await DeviceClient.connect(
		`${w.http.replace(/^http:/, "ws:")}/admin/ws`,
		await ownerHeaders(),
		deviceKey,
		[{ id: "nova", pub: (await loadOrCreateRunnerKey(w.paths.configDir)).pub }],
	);
	w.device = d;
	return d;
}

/** A page on the world's hub, paired with NOVA. */
export async function repoPage(w: RepoWorld): Promise<Page> {
	const a = await openAdmin(w.http, ownerHeaders);
	await pairInPage(a.page, controlSocket(w.paths), "Playwright");
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	return a.page;
}

const api = async (w: RepoWorld, path: string, init: RequestInit = {}) =>
	fetch(`${w.http}/admin/api/repos${path}`, {
		...init,
		headers: {
			...(await ownerHeaders()),
			"X-Fox": "1",
			"Content-Type": "application/json",
		},
	});

/** GET /admin/api/repos. */
async function repoList(w: RepoWorld): Promise<ListedRepo[]> {
	const res = await api(w, "");
	assert.equal(res.status, 200, await res.clone().text());
	return ((await res.json()) as { repos: ListedRepo[] }).repos;
}

export const repoListed = async (w: RepoWorld, name: string) =>
	(await repoList(w)).find((r) => r.name === name);

/** POST a repo signed by `key` (the test device by default); the response. */
export async function repoAdd(
	w: RepoWorld,
	r: { name: string; url: string; path: string; deploy?: string },
	key = deviceKey,
) {
	return api(w, "", {
		method: "POST",
		body: JSON.stringify({
			config: await signRepoConfig(key, { deploy: "", ...r }),
		}),
	});
}

/** PUT repo `r.name`'s settings signed by `key`; the response. */
export async function repoPut(
	w: RepoWorld,
	r: { name: string; url: string; path: string; deploy?: string },
	key = deviceKey,
) {
	return api(w, `/${encodeURIComponent(r.name)}`, {
		method: "PUT",
		body: JSON.stringify({
			version: w.repos.get(r.name)?.config?.id,
			config: await signRepoConfig(key, { deploy: "", ...r }),
		}),
	});
}

/** repoAdd that must succeed. */
export async function repoAdded(
	w: RepoWorld,
	r: { name: string; url: string; path: string; deploy?: string },
) {
	const res = await repoAdd(w, r);
	assert.equal(res.status, 200, await res.text());
}

/**
 * A hub that changes a repo's row behind the owner's back: a plain SQL
 * UPDATE of the `repos` table (the hub reads it on every use).
 */
export function repoTamper(
	w: Pick<RepoWorld, "db">,
	name: string,
	set: Partial<Record<"url" | "path" | "deploy" | "config", string | null>>,
) {
	const d = new DatabaseSync(w.db);
	try {
		const cols = Object.keys(set);
		const r = d
			.prepare(
				`UPDATE repos SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE name = ?`,
			)
			.run(...cols.map((c) => set[c as keyof typeof set] ?? null), name);
		assert.equal(r.changes, 1, `tampered row ${name}`);
	} finally {
		d.close();
	}
}

/** An unsigned repo row as the import leaves it. */
export function repoUnsigned(
	w: RepoWorld,
	r: { name: string; path: string; url?: string },
) {
	const d = new DatabaseSync(w.db);
	try {
		d.prepare(
			"INSERT INTO repos (name, path, url, deploy, config) VALUES (?, ?, ?, '', NULL)",
		).run(r.name, r.path, r.url ?? "");
	} finally {
		d.close();
	}
}

export const repoTicket = (w: RepoWorld, id: number) =>
	w.tickets.get(id) as Ticket;

/** Every event text of ticket `id` plus its blocker, as one string. */
export const repoTexts = (w: RepoWorld, id: number) =>
	[
		...w.tickets.events(id).map((e) => e.text),
		JSON.stringify(repoTicket(w, id).blocker ?? {}),
	].join("\n");

/** A ready ticket on `repo`, approved by the device. */
export async function repoReady(
	w: RepoWorld,
	title: string,
	repo: string,
): Promise<number> {
	const id = w.tickets.create(
		{
			title,
			repo,
			story: `身為擁有者，我想要${title}。`,
			acceptance: ["照做"],
		},
		"user",
	).id;
	await repoApprove(w, id);
	return id;
}

/** Draft `id` approved by the device: ready. */
export async function repoApprove(w: RepoWorld, id: number) {
	w.tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await signAuthorization(deviceKey, repoTicket(w, id)),
	);
}

/**
 * A ticket that ran on nova and was handed in, as a hand-in leaves it: a
 * branch off fox-sync's main in the clone at `<home>/<path>` with one
 * commit writing `file`, pushed to fox-sync. No claude session.
 */
export async function repoHandIn(
	w: RepoWorld,
	repo: { name: string; path: string },
	title: string,
	file: string,
) {
	const id = await repoReady(w, title, repo.name);
	await repoHandInReady(w, id, repo, file);
	return id;
}

/** repoHandIn for the ready ticket `id`. */
export async function repoHandInReady(
	w: RepoWorld,
	id: number,
	repo: { path: string },
	file: string,
) {
	const { title } = repoTicket(w, id);
	const sid = `nova-hand-${id}`;
	w.tickets.start(id, sid, "nova");
	const dir = join(w.home, repo.path);
	const branch = `fox/hand-${id}`;
	git(dir, "fetch", "-q", "fox-sync");
	git(dir, "branch", "-q", branch, "fox-sync/main");
	const wt = join(w.dir, `wt-${id}`);
	git(dir, "worktree", "add", "-q", wt, branch);
	await writeFile(join(wt, file), `${title}\n`);
	git(wt, "add", ".");
	git(wt, "commit", "-qm", `${title}: ${file}`);
	const head = git(wt, "rev-parse", "HEAD");
	git(wt, "push", "-q", "fox-sync", `+${branch}:${branch}`);
	git(dir, "worktree", "remove", "--force", wt);
	w.tickets.sessionOp(id, sid, "status", {
		status: "review",
		subject: "add the work",
		branch,
		head,
	});
}

/**
 * Ticket `id`, running on nova in a real fake-claude session, hands in
 * one commit writing `file` through its own `ticket status review`.
 * Returns the session's worktree.
 */
export async function repoSessionHandIn(
	w: RepoWorld,
	id: number,
	file: string,
) {
	const sid = await ticketRunning(
		id,
		() => repoTicket(w, id),
		{ runner: w.logs },
		(t) => t.sessions.at(-1),
	);
	const out = () =>
		readFile(join(w.paths.stateDir, "sessions", sid, "out.jsonl"), "utf8")
			.catch(() => "")
			.then((s) =>
				s
					.split("\n")
					.filter(Boolean)
					.map((l) => JSON.parse(l) as Record<string, unknown>),
			);
	const init = (await waitFor(
		async () => (await out())[0],
		`init of ${sid}`,
	)) as { foxEnv: Record<string, string> };
	await waitFor(async () => {
		const lines = await out();
		const lastUser = lines.findLastIndex((l) => l.type === "user");
		return lines.findIndex((l, i) => i > lastUser && l.type === "result") > 0;
	}, `the last turn of ${sid}`);
	const wt = join(w.paths.stateDir, "worktrees", sid);
	await writeFile(join(wt, file), "x\n");
	git(wt, "add", ".");
	git(wt, "commit", "-qm", `FOX-${id}: ${file}`);
	await ticketCall(
		controlSocket(w.paths),
		init.foxEnv.FOX_SESSION_TOKEN,
		"status",
		{ status: "review", subject: "add the work" },
	);
	assert.equal(repoTicket(w, id).status, "review");
	return wt;
}

/** Ticket `id` reaches `status`; else the error carries its last events. */
export const repoStatus = (
	w: RepoWorld,
	id: number,
	status: Ticket["status"],
	ms = 30_000,
) =>
	waitFor(
		() => repoTicket(w, id).status === status,
		`ticket ${id} ${status}`,
		ms,
	).catch((e: Error) => {
		throw new Error(`${e.message}; events: ${repoTexts(w, id)}`);
	});

/** Waits until ticket `id`'s events match `re`; returns them as text. */
export const repoSays = (w: RepoWorld, id: number, re: RegExp, ms = 30_000) =>
	waitFor(
		() => re.test(repoTexts(w, id)) && repoTexts(w, id),
		`ticket ${id} says ${re}`,
		ms,
	).catch((e: Error) => {
		throw new Error(`${e.message}; events: ${repoTexts(w, id)}`);
	});

/** A deploy script that appends `<ticket> <tag> <cwd>` to `marker`. */
export const markerScript = (marker: string, tag: string) =>
	`echo "$FOX_TICKET ${tag} $PWD" >> ${JSON.stringify(marker)}\necho deploy-${tag}-ran\n`;

/** The marker file's lines (none if it does not exist). */
export const markerLines = async (marker: string) =>
	(await readFile(marker, "utf8").catch(() => "")).split("\n").filter(Boolean);
