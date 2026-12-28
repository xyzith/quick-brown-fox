/**
 * The FOX-149 world: which repos each runner handles. Each test its own
 * hub (hub.db file, repo settings in `RepoStore` as the Repos tab keeps
 * them, a daily store and a hub clock the test may move) with a NOVA and
 * a Rho runner (ids `nova`, `rho`; own homes, config and state dirs,
 * devices.json trusting the test device), given no repo list: they take
 * the hub's. Two repos, `fox` and `win-app` (a made-up stand-in for
 * the spec's Windows-only repo), each with a bare canonical copy of its
 * own (its signed Git URL), cloned at `work/<name>` under both homes with
 * `fox-sync`. Each canonical copy's `.fox/test-unit` and `test-e2e`
 * are fakes that pass, note `start|end <repo> <kind> <cwd>` in the
 * world's marker and sleep `slow.txt` seconds (none: no sleep).
 * Call `rrSetup` in `before` and `rrTeardown` in `afterEach`.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
	signRepoConfig,
	type Ticket,
} from "@fox/shared";
import type { Page } from "playwright";
import { DailyStore } from "../../../hub/src/daily.ts";
import type { Relay } from "../../../hub/src/relay.ts";
import { RepoStore } from "../../../hub/src/repos.ts";
import { RunnerStore } from "../../../hub/src/runners.ts";
import { TicketStore } from "../../../hub/src/tickets.ts";
import { DeviceClient } from "../../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../../src/paths.ts";
import { Runner } from "../../src/runner.ts";
import { loadOrCreateRunnerKey } from "../../src/store.ts";
import { jwt, ownerHeaders } from "./access.ts";
import {
	type AdminPage,
	buildWeb,
	openAdmin,
	pairInPage,
	runnerDetails,
	webDirs,
} from "./browser.ts";
import { startHub } from "./hub.ts";
import { button } from "./tickets-ui.ts";
import { git, sleep, waitFor } from "./util.ts";

const FAKE = fileURLToPath(new URL("./fake-claude.mjs", import.meta.url));

/** The two listed repos. */
export const RR_REPOS = ["fox", "win-app"] as const;
export const rrPath = (repo: string) => `work/${repo}`;

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "runner.access" },
		"aud-runner",
	),
});

let tmp: string;
let deviceKey: SigningKey;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let world: RrWorld | undefined;
let n = 0;

/** The device key both runners trust. */
export const rrDeviceKey = () => deviceKey;

export interface RrWorld {
	dir: string;
	db: string;
	http: string;
	/** Each repo's bare canonical copy (its Git URL). */
	ups: Record<string, string>;
	relay: Relay;
	repos: RepoStore;
	tickets: TicketStore;
	runners: RunnerStore;
	daily: DailyStore;
	paths: Record<RunnerId, RunnerPaths>;
	homes: Record<RunnerId, string>;
	live: Partial<Record<RunnerId, Runner>>;
	logs: Record<RunnerId, string[]>;
	/** Where the fake suites note their runs. */
	marker: string;
	/** How far the hub clock is ahead of the real one. */
	skew: number;
	device?: DeviceClient;
	close(): Promise<void>;
}

const hubStops = new WeakMap<RrWorld, () => void>();

/** `before`: temp dir, device key; the web build when `web`. */
export async function rrSetup(prefix: string, o: { web?: boolean } = {}) {
	tmp = await mkdtemp(join(tmpdir(), prefix));
	deviceKey = await generateSigningKey();
	if (o.web) {
		web = await webDirs();
		await buildWeb(web);
	}
}

/** `afterEach`: closes the last world. */
export async function rrTeardown() {
	await world?.close();
	world = undefined;
}

const fakeSuite = (
	marker: string,
	repo: string,
	kind: string,
) => `#!/usr/bin/env bash
note() { echo "$1 ${repo} ${kind} $PWD" >> ${JSON.stringify(marker)}; }
note start
sleep "$(cat slow.txt 2>/dev/null || echo 0)"
note end
echo "TAP version 13"
echo "ok 1 - fake ${repo} ${kind}"
echo "1..1"
echo "# pass 1"
echo "# fail 0"
`;

async function canonical(dir: string, repo: string, marker: string) {
	const work = join(dir, `seed-${repo}`);
	await mkdir(join(work, ".fox"), { recursive: true });
	git(work, "init", "-q", "-b", "main");
	await writeFile(join(work, "a.txt"), `${repo}\n`);
	for (const kind of ["unit", "e2e"])
		await writeFile(
			join(work, ".fox", `test-${kind}`),
			fakeSuite(marker, repo, kind),
		);
	git(work, "add", ".");
	git(work, "commit", "-qm", "init");
	const up = join(dir, `${repo}.git`);
	execFileSync("git", ["clone", "-q", "--bare", work, up]);
	return up;
}

async function bootHub(w: RrWorld, port = 0) {
	const hub = await startHub(
		{
			...(web && { web }),
			tickets: w.tickets,
			runners: w.runners,
			repos: w.repos,
			daily: w.daily,
			scheduleMs: 100,
			dailyMs: 100,
			offlineGraceMs: 0,
			now: () => Date.now() + w.skew,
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

function openStores(w: RrWorld) {
	w.runners = new RunnerStore(w.db);
	w.repos = new RepoStore(w.db);
	w.tickets = new TicketStore(
		w.db,
		undefined,
		w.repos as unknown as readonly Repo[],
	);
	w.daily = new DailyStore(w.db);
}

/** The admin API as the owner: status and JSON body. */
export async function rrApi(
	w: RrWorld,
	method: string,
	path: string,
	body?: unknown,
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
	const res = await fetch(`${w.http}/admin/api${path}`, {
		method,
		headers: {
			...(await ownerHeaders()),
			"X-Fox": "1",
			"Content-Type": "application/json",
		},
		...(body !== undefined && { body: JSON.stringify(body) }),
	});
	const text = await res.text();
	let json: Record<string, unknown> = {};
	try {
		json = JSON.parse(text);
	} catch {}
	return { status: res.status, json, text };
}

/**
 * The world. `oldDb` runs on the fresh hub.db path before any store of
 * this world opens it (a hub.db from before FOX-149). `order`: the
 * owner's runner order.
 */
export async function rrWorld(
	o: { order?: RunnerId[]; oldDb?: (db: string) => void } = {},
): Promise<RrWorld> {
	const dir = join(tmp, `w${++n}`);
	await mkdir(dir, { recursive: true });
	const marker = join(dir, "marker.log");
	const db = join(dir, "hub.db");
	const ups: Record<string, string> = {};
	for (const r of RR_REPOS) ups[r] = await canonical(dir, r, marker);
	const w = {
		dir,
		db,
		ups,
		marker,
		skew: 0,
		paths: {},
		homes: {},
		live: {},
		logs: {},
	} as unknown as RrWorld;
	o.oldDb?.(db);
	openStores(w);
	for (const [id, name] of [
		["nova", "NOVA"],
		["rho", "Rho"],
	] as const) {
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
		await mkdir(join(home, "work"), { recursive: true });
		for (const r of RR_REPOS) {
			const clone = join(home, rrPath(r));
			execFileSync("git", ["clone", "-q", "-o", "fox-sync", ups[r], clone]);
			git(clone, "config", "user.email", "t@example.invalid");
			git(clone, "config", "user.name", "t");
		}
		w.paths[id] = p;
		w.homes[id] = home;
		w.logs[id] = [];
		if (!w.runners.list().some((r) => r.id === id))
			w.runners.add((await loadOrCreateRunnerKey(p.configDir)).pub, name, id);
	}
	if (o.order) w.runners.setOrder(o.order);
	await bootHub(w);
	for (const r of RR_REPOS) await rrAddRepo(w, r, ups[r]);
	w.close = async () => {
		w.device?.close();
		for (const r of Object.values(w.live)) await r?.stop();
		w.live = {};
		hubStops.get(w)?.();
	};
	world = w;
	return w;
}

/** Adds repo `name` (Git URL `url`, path work/<name>) signed by the device, as the Repos tab does. */
export async function rrAddRepo(w: RrWorld, name: string, url: string) {
	const r = await rrApi(w, "POST", "/repos", {
		config: await signRepoConfig(deviceKey, {
			name,
			url,
			path: rrPath(name),
			deploy: "",
		}),
	});
	assert.equal(r.status, 200, `add repo ${name}: ${r.text}`);
}

/**
 * A real hub restart on the same hub.db and port: every socket cut, the
 * stores reopened, a new hub listening; runners and pages dial in again.
 */
export async function rrReboot(w: RrWorld) {
	const port = Number(new URL(w.http).port);
	hubStops.get(w)?.();
	w.tickets.close();
	w.runners.close();
	w.repos.close();
	w.daily.close();
	openStores(w);
	for (let i = 0; ; i++)
		try {
			await bootHub(w, port);
			return;
		} catch (e) {
			if (i > 20) throw e;
			await sleep(100);
		}
}

/** Runner `id` (no repo list: it takes the hub's), online and reported. */
export async function rrRunner(
	w: RrWorld,
	id: RunnerId,
	o: Record<string, unknown> = {},
) {
	const r = new Runner({
		paths: w.paths[id],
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

/** Stops runner `id` and waits until the hub has it offline. */
export async function rrStop(w: RrWorld, id: RunnerId) {
	await w.live[id]?.stop();
	delete w.live[id];
	await waitFor(() => !w.relay.runnerState(id).online, `${id} offline`);
}

/** The test device on /admin/ws, both runners' keys pinned. */
export async function rrDevice(w: RrWorld) {
	const pins = [];
	for (const id of ["nova", "rho"] as const)
		pins.push({
			id,
			pub: (await loadOrCreateRunnerKey(w.paths[id].configDir)).pub,
		});
	const d = await DeviceClient.connect(
		`${w.http.replace(/^http:/, "ws:")}/admin/ws`,
		await ownerHeaders(),
		deviceKey,
		pins,
	);
	w.device = d;
	return d;
}

/**
 * A page on the world's hub paired with NOVA, and with the Rho from its
 * Runner card when the Rho is online.
 */
export async function rrPage(
	w: RrWorld,
): Promise<AdminPage & { refreshHeaders(): Promise<void> }> {
	const a = await openAdmin(w.http, ownerHeaders);
	await pairInPage(a.page, controlSocket(w.paths.nova), "Playwright", "nova");
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	if (w.live.rho) {
		await rrTab(a.page, "Runners");
		// In the Details dialog (FOX-165); Pair closes it.
		const details = await runnerDetails(rrCard(a.page, "rho"));
		await button(details, "Pair with this browser").click();
		await pairInPage(a.page, controlSocket(w.paths.rho), "Playwright Rho");
	}
	return a;
}

/** Clicks tab `name` in the page's tab bar. */
export async function rrTab(page: Page, name: string) {
	await page
		.locator("nav.tabs")
		.getByRole("button", { name, exact: true })
		.click();
}

/** Runner `id`'s card in the Runner tab. */
export const rrCard = (page: Page, id: RunnerId) =>
	page
		.locator("fox-app main > fox-runners")
		.locator(`article.runner-card[data-runner="${id}"]`);

/**
 * Assumed (FOX-149): the card's repo setting is a `div.runner-repos` with
 * one checkbox per listed repo, labelled with the repo's name; ticked =
 * the runner handles it; a change is saved at once. In the card's Details
 * dialog since FOX-165: found while it is closed too (to read), but open it
 * (`runnerDetails`) to tick or untick one.
 */
export const rrRepoBox = (page: Page, id: RunnerId, repo: string) =>
	rrCard(page, id)
		.locator("div.runner-repos")
		.getByRole("checkbox", { name: repo, exact: true, includeHidden: true });

/**
 * Assumed (FOX-149): `GET /admin/api/runners` carries `repoOff`, runner
 * id → the repos it does not handle (only those stored; missing = none).
 */
export async function rrRepoOff(w: RrWorld): Promise<Record<string, string[]>> {
	const r = await rrApi(w, "GET", "/runners");
	assert.equal(r.status, 200, r.text);
	const off = r.json.repoOff;
	assert.ok(
		off && typeof off === "object",
		`GET /admin/api/runners carries repoOff: ${r.text.slice(0, 400)}`,
	);
	return off as Record<string, string[]>;
}

/**
 * Assumed (FOX-149): `PUT /admin/api/runners/:id/repos {repos: {<name>:
 * bool}}` (a patch, like caps) answers `{repoOff: string[]}`, the repos
 * runner `id` does not handle now.
 */
export async function rrSetRepos(
	w: RrWorld,
	id: RunnerId,
	repos: Record<string, boolean>,
): Promise<string[]> {
	const r = await rrApi(w, "PUT", `/runners/${id}/repos`, { repos });
	assert.equal(r.status, 200, `PUT /admin/api/runners/${id}/repos: ${r.text}`);
	const off = r.json.repoOff;
	assert.ok(Array.isArray(off), `answers repoOff: ${r.text}`);
	return off as string[];
}

export const rrTicket = (w: RrWorld, id: number) => w.tickets.get(id) as Ticket;

/** A ready ticket on `repo`, approved by the device. */
export async function rrReady(
	w: RrWorld,
	title: string,
	repo: string,
): Promise<number> {
	const id = w.tickets.create(
		{
			title,
			repo,
			story: `As the owner I want ${title}.`,
			acceptance: ["do it"],
		},
		"user",
	).id;
	w.tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await signAuthorization(deviceKey, rrTicket(w, id)),
	);
	return id;
}

/** One line of the fake suites' marker. */
export interface RrRun {
	ev: "start" | "end";
	repo: string;
	kind: string;
	pwd: string;
}
export async function rrRuns(w: RrWorld): Promise<RrRun[]> {
	return (await readFile(w.marker, "utf8").catch(() => ""))
		.split("\n")
		.filter(Boolean)
		.map((l) => {
			const [ev, repo, kind, pwd] = l.split(" ");
			return { ev, repo, kind, pwd } as RrRun;
		});
}

/** The runner whose home or state dir a run's cwd is under. */
export const rrRanOn = (w: RrWorld, r: RrRun) =>
	Object.keys(w.homes).find((id) =>
		[w.homes[id], w.paths[id].stateDir].some((p) => r.pwd.startsWith(`${p}/`)),
	);
