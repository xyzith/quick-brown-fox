/**
 * FOX-107 end to end: several runners on one machine, each with its own
 * claude config dir (CLAUDE_CONFIG_DIR, so its own Claude account) and its
 * own repo root. Each test starts its own hub (hub.db file) and seeds the
 * pairing table with runners `a` (Alpha) and `b` (Beta): each has its own
 * config and state dir, its own home and a clone of one bare `fox-sync` the
 * test owns (under its home, or under its repo root where the test gives
 * one), and runs fake claude, whose init line says which config dir,
 * account, settings and plugins it saw (`fakeConfig`) and which writes a
 * transcript under `<configDir>/projects/`. The page pairs with Alpha (and
 * with Beta from its card where it commands it); the device
 * (`DeviceClient`, key in every runner's devices.json) does the protocol half.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import {
	dateTimeText,
	generateSigningKey,
	type Repo,
	type SessionHistory,
	type SigningKey,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { serveOptions } from "../src/serve-options.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import {
	buildWeb,
	closeBrowser,
	openAdmin,
	pairInPage,
	runnerDetails,
	webDirs,
} from "./fixtures/browser.ts";
import { finishHolds } from "./fixtures/finish-world.ts";
import { sessionInit, startHub } from "./fixtures/hub.ts";
import { FAKE_CLAUDE } from "./fixtures/session-env.ts";
import { button, reloadTickets, ticketList } from "./fixtures/tickets-ui.ts";
import { git, gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const REL = "work/fox";
const DAY = 86_400_000;
const ACCOUNT_X = "00000000-0000-4000-8000-000000000001";
const ACCOUNT_Y = "00000000-0000-4000-8000-000000000002";
const ACCOUNT_Z = "00000000-0000-4000-8000-000000000003";

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "runner.access" },
		"aud-runner",
	),
});

/** What FOX-107 adds to a runner's state at the hub. */
type State = {
	online: boolean;
	autoStart?: boolean;
	account?: string;
	quota?: { ok: boolean };
};
/** What fake claude's init line says about its config dir (FOX-107). */
interface FakeConfig {
	configDir: string | null;
	account: string | null;
	settings: unknown;
	plugins: string[] | null;
}
/** The runner's own install settings (FOX-107 Runner options). */
interface Install {
	claudeConfigDir?: string;
	repoRoot?: string;
}

let tmp: string;
const repos: Repo[] = [{ name: "fox", path: REL }];
let deviceKey: SigningKey;
let web: Awaited<ReturnType<typeof webDirs>>;
/** The test process's CLAUDE_CONFIG_DIR, put back after the file. */
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;

interface MultiWorld {
	dir: string;
	up: string;
	http: string;
	relay: Relay;
	tickets: TicketStore;
	paths: Record<string, RunnerPaths>;
	homes: Record<string, string>;
	clones: Record<string, string>;
	/** Each runner's repo root, when the test gave it one. */
	roots: Record<string, string>;
	live: Record<string, Runner>;
	logs: Record<string, string[]>;
	device?: DeviceClient;
	close(): Promise<void>;
}
let world: MultiWorld | undefined;
let n = 0;

/**
 * A hub with runners `a` (Alpha) and `b` (Beta) approved. `rooted` lists
 * the runners whose clone lives under a repo root of their own
 * (`<dir>/<id>-root/work/fox`; their home then has no clone at all).
 */
async function multiWorld(o: { rooted?: string[] } = {}): Promise<MultiWorld> {
	const dir = join(tmp, `w${++n}`);
	await mkdir(dir, { recursive: true });
	const work = gitRepo(join(dir, "seed"));
	const up = join(dir, "up.git");
	execFileSync("git", ["clone", "-q", "--bare", work, up]);
	const runners = new RunnerStore(join(dir, "hub.db"));
	const tickets = new TicketStore(join(dir, "hub.db"), undefined, repos);
	const w = {
		dir,
		up,
		tickets,
		paths: {},
		homes: {},
		clones: {},
		roots: {},
		live: {},
		logs: {},
	} as unknown as MultiWorld;
	for (const [id, name] of [
		["a", "Alpha"],
		["b", "Beta"],
	]) {
		const p = {
			configDir: join(dir, `${id}-config`),
			stateDir: join(dir, `${id}-state`),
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
		w.paths[id] = p;
		const home = join(dir, `${id}-home`);
		await mkdir(home, { recursive: true });
		w.homes[id] = home;
		const base = o.rooted?.includes(id) ? join(dir, `${id}-root`) : home;
		if (base !== home) w.roots[id] = base;
		const clone = join(base, REL);
		await mkdir(join(base, "work"), { recursive: true });
		execFileSync("git", ["clone", "-q", "-o", "fox-sync", up, clone]);
		git(clone, "config", "user.email", "t@example.invalid");
		git(clone, "config", "user.name", "t");
		w.clones[id] = clone;
		w.logs[id] = [];
		runners.add(
			(await loadOrCreateRunnerKey(p.configDir)).pub,
			name,
			id as never,
		);
	}
	const hub = await startHub({
		web,
		tickets,
		runners,
		repos,
		scheduleMs: 100,
		offlineGraceMs: 0,
	});
	w.http = hub.http;
	w.relay = hub.relay;
	w.close = async () => {
		w.device?.close();
		for (const r of Object.values(w.live)) await r.stop();
		w.live = {};
		hub.made.close();
		hub.server.close();
	};
	world = w;
	return w;
}

/** A Runner for `id`'s dirs with FOX-107's install settings, if given. */
function makeRunner(w: MultiWorld, id: string, o: Install = {}) {
	return new Runner({
		paths: w.paths[id],
		repos,
		home: w.homes[id],
		hubUrl: `${w.http.replace(/^http:/, "ws:")}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE_CLAUDE] },
		log: (m: string) => {
			w.logs[id].push(m);
			if (process.env.FOX_E2E_LOG) console.error(`[${id}] ${m}`);
		},
		selfCheckIntervalMs: 150,
		quotaProbeIdleMs: 3_600_000,
		...o,
	} as unknown as ConstructorParameters<typeof Runner>[0]);
}

const stateOf = (w: MultiWorld, id: string) =>
	(w.relay.schedulingState as unknown as (id: string) => State)(id);

/** Starts runner `id` and waits until the hub has it online and reported. */
async function bring(w: MultiWorld, id: string, o: Install = {}) {
	const r = makeRunner(w, id, o);
	await r.start();
	try {
		await waitFor(
			() => stateOf(w, id).autoStart !== undefined,
			`${id} online and reported`,
		);
	} catch (e) {
		await r.stop();
		throw e;
	}
	// Only now: AC1's watch counts every live runner not online as dropped.
	w.live[id] = r;
	return r;
}

async function takeOff(w: MultiWorld, id: string) {
	await w.live[id]?.stop();
	delete w.live[id];
	await waitFor(() => !stateOf(w, id).online, `${id} offline`);
}

/**
 * A claude login in config dir `dir` as fake claude reads it:
 * `.credentials.json` (accountUuid in claudeAiOauth, the contract's
 * account) and `.claude.json`'s oauthAccount (its email).
 */
async function loginIn(
	dir: string,
	o: { account: string; email?: string; expiresAt?: number },
) {
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, ".credentials.json"),
		JSON.stringify({
			claudeAiOauth: {
				accessToken: "fake-access",
				refreshToken: "fake-refresh",
				expiresAt: Date.now() + 8 * 3_600_000,
				...(o.expiresAt !== undefined && {
					refreshTokenExpiresAt: o.expiresAt,
				}),
				subscriptionType: "max",
				accountUuid: o.account,
			},
		}),
		{ mode: 0o600 },
	);
	if (o.email)
		await writeFile(
			join(dir, ".claude.json"),
			JSON.stringify({
				oauthAccount: { accountUuid: o.account, emailAddress: o.email },
			}),
			{ mode: 0o600 },
		);
}

/** The owner's device, Alpha's key pinned (the others on first sight). */
async function deviceFor(w: MultiWorld) {
	const d = await DeviceClient.connect(
		`${w.http.replace(/^http:/, "ws:")}/admin/ws`,
		await ownerHeaders(),
		deviceKey,
		[
			{
				id: "a",
				pub: (await loadOrCreateRunnerKey(w.paths.a.configDir)).pub,
			},
		],
	);
	w.device = d;
	for (const id of Object.keys(w.live))
		await waitFor(() => d.isOnline(id as never), `the device sees ${id}`);
	return d;
}

const historyOn = (d: DeviceClient, id: string, sessionId: string) =>
	d.request<SessionHistory, "session.history">(
		"session.history",
		{ sessionId, fromSeq: 0 },
		id as never,
	);

/** A session on runner `id` whose turn ran `prompt`; its id once the turn's result is in. */
async function turnOn(
	d: DeviceClient,
	id: string,
	prompt: string,
): Promise<string> {
	const { sessionId } = await d.request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: REL, prompt }, id as never);
	await waitFor(
		async () =>
			(await historyOn(d, id, sessionId)).events.some(
				(e) => (e.event as { type: string }).type === "result",
			),
		`the turn of ${sessionId} on ${id}`,
	);
	return sessionId;
}

/** What the session's claude saw of its config dir (fake claude's init line). */
async function configSeen(
	d: DeviceClient,
	sessionId: string,
): Promise<FakeConfig> {
	const init = await sessionInit<{ fakeConfig?: FakeConfig }>(d, sessionId);
	assert.ok(init.fakeConfig, `the init line of ${sessionId}`);
	return init.fakeConfig;
}

/** Every file under `dir` (relative paths), [] when it is not there. */
const filesUnder = (dir: string): Promise<string[]> =>
	readdir(dir, { recursive: true }).catch(() => [] as string[]);

/** A ready ticket on the listed repo, approved by the device. */
async function readyFor(w: MultiWorld, title: string): Promise<number> {
	const id = w.tickets.create(
		{
			title,
			repo: "fox",
			story: `身為擁有者，我想要${title}。`,
			acceptance: ["照做"],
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
const ticketOf = (w: MultiWorld, id: number) => w.tickets.get(id) as Ticket;

/** `f` stays true for 1.5s (the scheduler ticks every 100ms). */
const holds = (f: () => boolean, what: string) => finishHolds(f, what, 1500);

/** A page on the world's hub, paired with Alpha. */
async function pagePairedWithA(w: MultiWorld) {
	const a = await openAdmin(w.http, ownerHeaders);
	await pairInPage(a.page, controlSocket(w.paths.a), "Playwright", "a");
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	return a.page;
}
const toTab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true }).click();
const cardOf = (page: Page, id: string) =>
	page.locator(
		`fox-app main > fox-runners article.runner-card[data-runner="${id}"]`,
	);
const lineOf = (page: Page, id: string) =>
	ticketList(page).locator(`div.autostart[data-runner="${id}"]`);

/** Pairs the page with runner `id` from its card in the Runner tab. */
async function pairWithCard(page: Page, w: MultiWorld, id: string) {
	await toTab(page, "Runners");
	// In the Details dialog (FOX-165); Pair closes it.
	await button(
		await runnerDetails(cardOf(page, id)),
		"Pair with this browser",
	).click({
		timeout: 10_000,
	});
	await pairInPage(page, controlSocket(w.paths[id]), `Playwright ${id}`);
}

const flat = async (l: Locator) =>
	((await l.textContent({ timeout: 1000 }).catch(() => "")) ?? "")
		.replace(/\s+/g, " ")
		.trim();
const shows = (l: Locator, want: RegExp | string, what: string, ms = 5000) =>
	waitFor(
		async () => {
			const t = await flat(l);
			return typeof want === "string" ? t === want : want.test(t);
		},
		what,
		ms,
	).catch(async (e: Error) => {
		throw new Error(
			`${e.message}; shows ${JSON.stringify(await flat(l).catch(() => "?"))}`,
		);
	});
/** What the card shows for a refresh token expiring at `ms`. */
const until = (ms: number) => dateTimeText(new Date(ms).toISOString());

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-multi-account-"));
	deviceKey = await generateSigningKey();
	web = await webDirs();
	await buildWeb(web);
});

afterEach(async () => {
	await world?.close();
	world = undefined;
	// Tests that stand in for ~/.claude set it; none leaks into the next.
	delete process.env.CLAUDE_CONFIG_DIR;
});

after(async () => {
	await closeBrowser();
	if (savedConfigDir !== undefined)
		process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
	if (!process.env.FOX_KEEP) await rm(tmp, { recursive: true, force: true });
	await rm(web.distDir, { recursive: true, force: true });
});

describe("several runners on one machine, one Claude account each (FOX-107)", () => {
	before(() => {
		delete process.env.CLAUDE_CONFIG_DIR;
	});

	test("Alpha with no install settings and Beta with its own claude config dir and repo root: two online cards that do not drop each other, each showing its claude config dir and repo root read-only, Alpha's marked (default) [FOX-107 AC1]", async () => {
		const w = await multiWorld({ rooted: ["b"] });
		const bClaude = join(w.dir, "b-claude");
		await bring(w, "a");
		let dropped = "";
		const watch = setInterval(() => {
			for (const id of Object.keys(w.live))
				if (!stateOf(w, id).online) dropped ||= id;
		}, 5);
		watch.unref();
		try {
			await bring(w, "b", { claudeConfigDir: bClaude, repoRoot: w.roots.b });
			const page = await pagePairedWithA(w);
			await toTab(page, "Runners");
			for (const id of ["a", "b"])
				await shows(
					cardOf(page, id).locator(".runner-online"),
					/^online$/,
					`${id} online`,
				);
			const install = (id: string) =>
				cardOf(page, id).locator("div.runner-install");
			await shows(
				install("a").locator("span.install-claude"),
				`${join(w.homes.a, ".claude")} (default)`,
				"Alpha's claude config dir, the default",
			);
			await shows(
				install("a").locator("span.install-repos"),
				`${w.homes.a} (default)`,
				"Alpha's repo root, the default",
			);
			await shows(
				install("b").locator("span.install-claude"),
				bClaude,
				"Beta's own claude config dir",
			);
			await shows(
				install("b").locator("span.install-repos"),
				w.roots.b,
				"Beta's own repo root",
			);
			for (const id of ["a", "b"])
				assert.equal(
					await install(id).locator("input, select, textarea").count(),
					0,
					`${id}'s install is read-only`,
				);
			await sleep(500);
			assert.equal(dropped, "", `${dropped} was disconnected`);
		} finally {
			clearInterval(watch);
		}
	});

	test("serve reads CLAUDE_CONFIG_DIR and RUNNER_REPO_ROOT (absolute or ~/…) from the runner's env, and leaves both out when unset [FOX-107 AC1] [FOX-107 AC8]", () => {
		const base = {
			HUB_URL: "wss://hub.example/runner/ws",
			CF_ACCESS_CLIENT_ID: "id",
			CF_ACCESS_CLIENT_SECRET: "secret",
			FOX_REPOS: join(tmp, "no-repos.json"),
		};
		const home = "/srv/home-of-runner";
		const set = serveOptions({
			env: {
				...base,
				CLAUDE_CONFIG_DIR: "/srv/claude-b",
				RUNNER_REPO_ROOT: "~/runner-b",
			},
			home,
			warn: () => {},
		}) as Record<string, unknown>;
		assert.equal(set.claudeConfigDir, "/srv/claude-b");
		assert.equal(set.repoRoot, join(home, "runner-b"));
		const abs = serveOptions({
			env: { ...base, RUNNER_REPO_ROOT: "/srv/repos-b" },
			home,
			warn: () => {},
		}) as Record<string, unknown>;
		assert.equal(abs.repoRoot, "/srv/repos-b");
		const unset = serveOptions({
			env: base,
			home,
			warn: () => {},
		}) as Record<string, unknown>;
		assert.equal("claudeConfigDir" in unset, false, "no claudeConfigDir");
		assert.equal("repoRoot" in unset, false, "no repoRoot");
	});

	test("Alpha on the default config dir logged in as X, Beta with its own dir: a web login as Y on Beta's card shows Y's login, email and expiry there, Alpha's card still shows X, and the default dir's credentials are untouched [FOX-107 AC2]", async () => {
		const w = await multiWorld();
		// Stands in for Alpha's ~/.claude (the runner's own env says where it is).
		const xDir = join(w.dir, "default-claude");
		const expX = Date.now() + 20 * DAY;
		await loginIn(xDir, {
			account: ACCOUNT_X,
			email: "x@example.com",
			expiresAt: expX,
		});
		process.env.CLAUDE_CONFIG_DIR = xDir;
		const xCreds = await readFile(join(xDir, ".credentials.json"), "utf8");
		const bDir = join(w.dir, "b-claude");
		await mkdir(bDir, { recursive: true });
		const expY = Date.now() + 25 * DAY;
		await writeFile(join(bDir, ".fake-login-expires"), String(expY));
		await writeFile(join(bDir, ".fake-login-account"), ACCOUNT_Y);
		await writeFile(join(bDir, ".fake-login-email"), "y@example.com");
		await bring(w, "a");
		await bring(w, "b", { claudeConfigDir: bDir });
		await waitFor(
			() => /not logged in/.test(w.relay.runnerState("b").env?.claude ?? ""),
			"Beta's self-check says not logged in",
		);
		const page = await pagePairedWithA(w);
		await pairWithCard(page, w, "b");
		await toTab(page, "Runners");
		const beta = cardOf(page, "b");
		await beta.locator("button.login").click();
		const flow = beta.locator("div.login-flow");
		await flow.waitFor({ timeout: 5000 });
		await flow.locator("input[name=code]").fill("GOOD#CODE");
		await button(flow, "Submit code").click();
		await shows(
			beta.locator(".agent-login"),
			`Logged in · max · y@example.com · until ${until(expY)}`,
			"Beta logged in as Y",
		);
		await shows(
			cardOf(page, "a").locator(".agent-login"),
			`Logged in · max · x@example.com · until ${until(expX)}`,
			"Alpha still X",
		);
		await waitFor(
			() => stateOf(w, "b").account === ACCOUNT_Y,
			"Beta reports account Y",
		);
		assert.equal(stateOf(w, "a").account, ACCOUNT_X, "Alpha reports X");
		assert.equal(
			await readFile(join(xDir, ".credentials.json"), "utf8"),
			xCreds,
			"the default dir's credentials untouched",
		);
		assert.equal(
			(await filesUnder(xDir)).includes(".fake-login-log"),
			false,
			"no login ran in the default dir",
		);
	});

	test("Alpha logged in as X and Beta as Y, each in its own config dir: each one's session runs claude with its own CLAUDE_CONFIG_DIR and account, and its transcript is under its own dir's projects/ [FOX-107 AC3]", async () => {
		const w = await multiWorld();
		const dirs = { a: join(w.dir, "a-claude"), b: join(w.dir, "b-claude") };
		await loginIn(dirs.a, { account: ACCOUNT_X, email: "x@example.com" });
		await loginIn(dirs.b, { account: ACCOUNT_Y, email: "y@example.com" });
		await bring(w, "a", { claudeConfigDir: dirs.a });
		await bring(w, "b", { claudeConfigDir: dirs.b });
		const d = await deviceFor(w);
		const sa = await turnOn(d, "a", "on Alpha");
		const sb = await turnOn(d, "b", "on Beta");
		const ca = await configSeen(d, sa);
		const cb = await configSeen(d, sb);
		assert.equal(ca.configDir, dirs.a, "Alpha's claude used Alpha's dir");
		assert.equal(cb.configDir, dirs.b, "Beta's claude used Beta's dir");
		assert.equal(ca.account, ACCOUNT_X);
		assert.equal(cb.account, ACCOUNT_Y);
		const inA = await filesUnder(join(dirs.a, "projects"));
		const inB = await filesUnder(join(dirs.b, "projects"));
		assert.ok(
			inA.some((f) => f.endsWith(`${sa}.jsonl`)),
			`Alpha's transcript in Alpha's dir: ${JSON.stringify(inA)}`,
		);
		assert.ok(
			inB.some((f) => f.endsWith(`${sb}.jsonl`)),
			`Beta's transcript in Beta's dir: ${JSON.stringify(inB)}`,
		);
		assert.ok(!inA.some((f) => f.includes(sb)), "none of Beta's in Alpha's");
		assert.ok(!inB.some((f) => f.includes(sa)), "none of Alpha's in Beta's");
		await waitFor(
			() =>
				stateOf(w, "a").account === ACCOUNT_X &&
				stateOf(w, "b").account === ACCOUNT_Y,
			"the hub has each runner's account",
		);
	});

	test("~/.claude with settings.json, CLAUDE.md and a plugin, Beta's own dir already holding a plain CLAUDE.md: after Beta starts, settings.json and plugins there are symlinks into ~/.claude, its CLAUDE.md is untouched (a log warning), and its session saw the shared settings and plugin [FOX-107 AC4]", async () => {
		const w = await multiWorld();
		const shared = join(w.homes.b, ".claude");
		await mkdir(join(shared, "plugins", "demo-plugin"), { recursive: true });
		await writeFile(
			join(shared, "plugins", "demo-plugin", "plugin.json"),
			JSON.stringify({ name: "demo-plugin" }),
		);
		const settings = { model: "fake-shared", env: { FOX107: "shared" } };
		await writeFile(join(shared, "settings.json"), JSON.stringify(settings));
		await writeFile(join(shared, "CLAUDE.md"), "shared rules\n");
		const bDir = join(w.dir, "b-claude");
		await loginIn(bDir, { account: ACCOUNT_Y });
		await writeFile(join(bDir, "CLAUDE.md"), "Beta's own rules\n");
		await bring(w, "b", { claudeConfigDir: bDir });
		for (const name of ["settings.json", "plugins"]) {
			const st = await lstat(join(bDir, name)).catch(() => undefined);
			assert.ok(st?.isSymbolicLink(), `${name} in Beta's dir is a symlink`);
			assert.equal(await readlink(join(bDir, name)), join(shared, name));
		}
		const md = await lstat(join(bDir, "CLAUDE.md"));
		assert.equal(md.isSymbolicLink(), false, "CLAUDE.md not replaced");
		assert.equal(
			await readFile(join(bDir, "CLAUDE.md"), "utf8"),
			"Beta's own rules\n",
		);
		assert.ok(
			w.logs.b.some((m) => /CLAUDE\.md/.test(m)),
			`a warning about CLAUDE.md: ${JSON.stringify(w.logs.b)}`,
		);
		assert.equal(
			(await lstat(join(bDir, ".credentials.json"))).isSymbolicLink(),
			false,
			"the login stays Beta's own",
		);
		assert.equal(
			await lstat(join(bDir, "skills")).catch(() => undefined),
			undefined,
			"nothing made for what ~/.claude does not have",
		);
		const d = await deviceFor(w);
		const sid = await turnOn(d, "b", "with shared settings");
		const seen = await configSeen(d, sid);
		assert.equal(seen.configDir, bDir);
		assert.deepEqual(seen.settings, settings, "the shared settings");
		assert.deepEqual(seen.plugins, ["demo-plugin"], "the shared plugin");
	});

	test("account X over its 5-hour threshold and account Y not, a ready ticket: Alpha (X) shows quota paused and takes nothing, Beta (Y) starts it [FOX-107 AC5]", async () => {
		const w = await multiWorld();
		const dirs = { a: join(w.dir, "a-claude"), b: join(w.dir, "b-claude") };
		await loginIn(dirs.a, { account: ACCOUNT_X });
		await loginIn(dirs.b, { account: ACCOUNT_Y });
		await bring(w, "a", { claudeConfigDir: dirs.a });
		await bring(w, "b", { claudeConfigDir: dirs.b });
		await waitFor(
			() =>
				stateOf(w, "a").account === ACCOUNT_X &&
				stateOf(w, "b").account === ACCOUNT_Y,
			"each runner's account reported",
		);
		const d = await deviceFor(w);
		await turnOn(d, "a", "RATE 0.95 0.1");
		await waitFor(
			() => stateOf(w, "a").quota?.ok === false,
			"Alpha's account over its threshold",
		);
		assert.notEqual(
			stateOf(w, "b").quota?.ok,
			false,
			"Beta's account is not held by X's use",
		);
		const id = await readyFor(w, "帳號 Y 開工");
		await waitFor(() => {
			const t = ticketOf(w, id);
			return t.status === "running" && t.ranOn === "b";
		}, `ticket ${id} running on Beta`);
		const page = await pagePairedWithA(w);
		await reloadTickets(page);
		await shows(lineOf(page, "a"), /Quota paused/, "Alpha quota paused");
		assert.doesNotMatch(await flat(lineOf(page, "b")), /Quota paused/);
	});

	test("Alpha and Beta logged in to the same account, Alpha's use over the 5-hour threshold: both hold, a ready ticket starts on neither and both lines say quota paused [FOX-107 AC6]", async () => {
		const w = await multiWorld();
		const dirs = { a: join(w.dir, "a-claude"), b: join(w.dir, "b-claude") };
		await loginIn(dirs.a, { account: ACCOUNT_Z });
		await loginIn(dirs.b, { account: ACCOUNT_Z });
		await bring(w, "a", { claudeConfigDir: dirs.a });
		await bring(w, "b", { claudeConfigDir: dirs.b });
		await waitFor(
			() =>
				stateOf(w, "a").account === ACCOUNT_Z &&
				stateOf(w, "b").account === ACCOUNT_Z,
			"both report account Z",
		);
		const d = await deviceFor(w);
		await turnOn(d, "a", "RATE 0.95 0.1");
		await waitFor(
			() =>
				stateOf(w, "a").quota?.ok === false &&
				stateOf(w, "b").quota?.ok === false,
			"both held by the account's use",
		);
		const id = await readyFor(w, "同帳號");
		await holds(() => ticketOf(w, id).status === "ready", "the ticket waits");
		const page = await pagePairedWithA(w);
		await reloadTickets(page);
		await shows(lineOf(page, "a"), /Quota paused/, "Alpha quota paused");
		await shows(lineOf(page, "b"), /Quota paused/, "Beta quota paused");
	});

	test("a runner with no claude config dir of its own restarted after the upgrade: its claude gets no CLAUDE_CONFIG_DIR, its login shows as before without a new login, runners without an account still share one quota, and its card says the default dir [FOX-107 AC7]", async () => {
		const w = await multiWorld();
		await bring(w, "a");
		await takeOff(w, "a");
		await bring(w, "a");
		await bring(w, "b");
		const d = await deviceFor(w);
		const sid = await turnOn(d, "a", "RATE 0.95 0.1");
		const seen = await configSeen(d, sid);
		assert.equal(seen.configDir, null, "no CLAUDE_CONFIG_DIR forced");
		assert.equal(stateOf(w, "a").account, undefined, "no account reported");
		await waitFor(
			() =>
				stateOf(w, "a").quota?.ok === false &&
				stateOf(w, "b").quota?.ok === false,
			"no-account runners held together, as before",
		);
		const page = await pagePairedWithA(w);
		await toTab(page, "Runners");
		const alpha = cardOf(page, "a");
		await shows(alpha.locator(".agent-login"), "Logged in · max", "login kept");
		await shows(
			alpha.locator("div.runner-install span.install-claude"),
			`${join(w.homes.a, ".claude")} (default)`,
			"the default config dir",
		);
	});

	test("Alpha and Beta each with a repo root of their own and a clone of the same fox-sync under it: two tickets of that repo start at once, one on each, each syncing and making its worktree in its own clone, no branch or file crossing over [FOX-107 AC8]", async () => {
		const w = await multiWorld({ rooted: ["a", "b"] });
		// fox-sync moves on after the clones: each start's sync must fetch it.
		const other = join(w.dir, "pusher");
		execFileSync("git", ["clone", "-q", w.up, other]);
		git(other, "config", "user.email", "t@example.invalid");
		git(other, "config", "user.name", "t");
		await writeFile(join(other, "new.txt"), "new\n");
		git(other, "add", ".");
		git(other, "commit", "-qm", "moved on");
		git(other, "push", "-q", "origin", "main");
		const head = git(w.up, "rev-parse", "main");
		await bring(w, "a", { repoRoot: w.roots.a });
		await bring(w, "b", { repoRoot: w.roots.b });
		const ids = [await readyFor(w, "第一張"), await readyFor(w, "第二張")];
		await waitFor(
			() => ids.every((id) => ticketOf(w, id).status === "running"),
			"both running",
			20_000,
		);
		assert.deepEqual(ids.map((id) => ticketOf(w, id).ranOn).toSorted(), [
			"a",
			"b",
		]);
		const foxBranches = (clone: string) =>
			git(clone, "for-each-ref", "--format=%(refname:short)", "refs/heads/fox/")
				.split("\n")
				.filter(Boolean);
		for (const id of ids) {
			const on = ticketOf(w, id).ranOn as string;
			const off = on === "a" ? "b" : "a";
			const clone = w.clones[on];
			assert.equal(
				git(clone, "rev-parse", "main"),
				head,
				`${on}'s clone synced`,
			);
			const sid = ticketOf(w, id).sessions.at(-1) as string;
			const branch = `fox/${sid.slice(0, 8)}`;
			assert.ok(
				foxBranches(clone).includes(branch),
				`${branch} in ${on}'s clone: ${foxBranches(clone)}`,
			);
			assert.ok(
				!foxBranches(w.clones[off]).includes(branch),
				`${branch} not in ${off}'s clone`,
			);
			const wt = git(clone, "worktree", "list", "--porcelain")
				.split("\n\n")
				.find((b) => b.includes(`branch refs/heads/${branch}`))
				?.match(/^worktree (.+)$/m)?.[1];
			assert.ok(wt, `${branch}'s worktree made from ${on}'s clone`);
			assert.equal(
				await readFile(join(wt, "new.txt"), "utf8"),
				"new\n",
				"the worktree starts at the synced main",
			);
		}
		for (const id of ["a", "b"])
			assert.deepEqual(
				await readdir(join(w.homes[id], "work")).catch(() => []),
				[],
				`nothing cloned or made under ${id}'s home`,
			);
	});
});
