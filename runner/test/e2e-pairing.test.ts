/**
 * FOX-22 end to end: runner identity by hub-side pairing. A real hub
 * (config from loadConfig, with the old CN envs still set), its SQLite
 * pairing table, real runners (NOVA and Rho roles, fake claude), hand-rolled
 * runner sockets for the handshake attacks, DeviceClient as the browser.
 * The Runner and 工單 tabs themselves are driven in headless Chromium (FOX-24, fixtures/browser.ts); the #22 tests
 * check what it shows through the same /admin/api/runners it reads.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
	runnerKeyCode,
	type SessionInfo,
	type SessionInspect,
	type SigningKey,
	signRunnerAuth,
	type Ticket,
} from "@fox/shared";
import type { Locator } from "playwright";
import WebSocket from "ws";
import { loadConfig } from "../../hub/src/config.ts";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, OWNER, ownerHeaders, TEAM } from "./fixtures/access.ts";
import {
	type AdminPage,
	buildWeb,
	closeBrowser,
	launchBrowser,
	openAdmin,
	pairInPage,
	runnerDetails,
	webDirs,
} from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import { git, gitRepo, homeIn, sleep, waitFor } from "./fixtures/util.ts";

/** The old per-runner CNs, still in the hub env (they must do nothing). */
const OLD_NOVA_CN = "nova-runner.access";
const OLD_RHO_CN = "rho-runner.access";
/** The one shared token everyone uses now. */
const SHARED_CN = "fox.access";
const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

/** `f` stays true for `ms`. */
async function holds(
	f: () => boolean | Promise<boolean>,
	what: string,
	ms = 600,
) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(20))
		assert.ok(await f(), what);
}

const runnerHeaders = async (cn = SHARED_CN) => ({
	"Cf-Access-Jwt-Assertion": await jwt({ common_name: cn }, "aud-runner"),
});

let tmp: string;
let base: string;
let http: string;
let server: TestHub["server"];
let made: TestHub["made"];
let relay: Relay;
let store: RunnerStore;
let tickets: TicketStore;
let repos: Repo[];
let repo: { nova: string; rho: string };
const configWarnings: string[] = [];
const hubLog: string[] = [];
let deviceKey: SigningKey;
let device: DeviceClient;
let novaPaths: RunnerPaths;
let rhoPaths: RunnerPaths;
let novaKey: SigningKey;
let rhoKey: SigningKey;
const live = new Set<Runner>();
const logs = new Map<Runner, string[]>();

let web: Awaited<ReturnType<typeof webDirs>>;

function makeRunner(
	o: {
		role?: "nova" | "rho";
		paths?: RunnerPaths;
		cn?: string;
		replacedDelayMs?: number;
	} = {},
) {
	const log: string[] = [];
	const r = new Runner({
		home: homeIn(tmp),
		paths: o.paths ?? (o.role === "rho" ? rhoPaths : novaPaths),
		repos,
		hubUrl: `${base}/runner/ws`,
		hubHeaders: () => runnerHeaders(o.cn),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m) => log.push(m),
		replacedDelayMs: o.replacedDelayMs ?? 500,
		selfCheckIntervalMs: 60_000,
	});
	logs.set(r, log);
	return r;
}
async function up(r: Runner) {
	await r.start();
	live.add(r);
	return r;
}
async function down(r: Runner | undefined) {
	if (!r || !live.has(r)) return;
	live.delete(r);
	await r.stop();
}
const logOf = (r: Runner) => logs.get(r) ?? [];

async function api<T = unknown>(
	method: string,
	path: string,
	body?: unknown,
): Promise<{ status: number; json: T }> {
	const res = await fetch(`${http}/admin/api/runners${path}`, {
		method,
		headers: {
			...(await ownerHeaders()),
			"X-Fox": "1",
			...(body !== undefined && { "Content-Type": "application/json" }),
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return { status: res.status, json: (await res.json()) as T };
}
type Listing = {
	pending: { pub: string; code: string; name?: string }[];
	paired: {
		pub: string;
		code: string;
		name: string;
		id: string;
		online: boolean;
	}[];
};
const listing = async () => (await api<Listing>("GET", "")).json;
/** Approves a pending runner by name (FOX-106: no role); its runner id. */
const approve = async (pub: string, name: string): Promise<string> => {
	const r = await api<{ runner: { id: string } }>("POST", `/${pub}/approve`, {
		name,
	});
	assert.equal(r.status, 200, JSON.stringify(r.json));
	return r.json.runner.id;
};
const pendingIn = async (pub: string) =>
	(await listing()).pending.some((p) => p.pub === pub);

/** A runner socket we drive by hand. `answer` signs (or fakes) the challenge. */
async function rawRunner(
	pub: string,
	answer: ((nonce: string) => Promise<string | undefined>) | undefined,
	cn = SHARED_CN,
) {
	const frames: { t: string; nonce?: string; state?: string }[] = [];
	const ws = new WebSocket(`${base}/runner/ws`, {
		headers: await runnerHeaders(cn),
	});
	let closed: number | undefined;
	const closedP = new Promise<number>((res) =>
		ws.once("close", (code) => {
			closed = code;
			res(code);
		}),
	);
	ws.on("message", async (d) => {
		const f = JSON.parse(String(d));
		frames.push(f);
		if (f.t === "challenge" && answer) {
			const sig = await answer(f.nonce);
			if (sig !== undefined && ws.readyState === WebSocket.OPEN)
				ws.send(JSON.stringify({ t: "auth", sig }));
		}
	});
	await new Promise<void>((res, rej) => {
		ws.once("open", () => res());
		ws.once("unexpected-response", (_q, r) =>
			rej(new Error(`HTTP ${r.statusCode}`)),
		);
	});
	ws.send(JSON.stringify({ t: "hello", runnerPub: pub, protocol: 1 }));
	const challenge = waitFor(
		() => frames.find((f) => f.t === "challenge")?.nonce,
		"challenge",
	);
	return {
		ws,
		frames,
		challenge,
		closedP,
		get closed() {
			return closed;
		},
		state: () => [...frames].reverse().find((f) => f.t === "auth.state")?.state,
		close: () => ws.close(),
	};
}

const sessionsOf = async (p: RunnerPaths) =>
	(await readdir(join(p.stateDir, "sessions")).catch(() => [])).length;
const must = (id: number) => tickets.get(id) as Ticket;
const mk = (title: string) =>
	tickets.create(
		{
			title,
			repo: "fox",
			story: `身為擁有者，我想要${title}。`,
			acceptance: ["照做"],
		},
		"user",
	).id;
async function toReady(id: number) {
	tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await device.authorize(must(id)),
	);
}
const started = (id: number) =>
	waitFor(() => {
		const t = tickets.get(id);
		return t?.status === "running" && t.sessions.at(-1);
	}, `ticket ${id} running`);
function settle() {
	for (const t of tickets.list())
		if (["ready", "running", "blocked"].includes(t.status))
			tickets.setStatusByUser(t.id, "cancelled");
}

/** Every runner down, the pairing table empty. */
async function reset() {
	settle();
	for (const r of [...live]) await down(r);
	for (const r of store.list()) store.remove(r.pub);
	await waitFor(async () => {
		const l = await listing();
		return l.pending.length === 0 && !device.anyOnline;
	}, "hub back to empty");
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-pairing-"));
	repo = { nova: join(tmp, "repo-nova"), rho: join(tmp, "repo-rho") };
	await gitRepo(repo.nova);
	await gitRepo(repo.rho);
	// One absolute entry: the same clone for both runners here; each
	// runner's self-check wants fox-sync on it (FOX-59).
	git(repo.nova, "remote", "add", "fox-sync", repo.nova);
	repos = [{ name: "fox", path: repo.nova }];
	// The hub env after the deploy: the old CN env not yet removed.
	const config = loadConfig(
		{
			OWNER_EMAILS: OWNER,
			ACCESS_TEAM_DOMAIN: TEAM,
			ACCESS_AUD_HUB: "aud-hub",
			ACCESS_AUD_ADMIN: "aud-admin",
			ACCESS_AUD_RUNNER: "aud-runner",
			RUNNER_TOKEN_CN: OLD_NOVA_CN,
		},
		(m) => configWarnings.push(m),
	);
	store = new RunnerStore(join(tmp, "hub.db"));
	tickets = new TicketStore(join(tmp, "hub.db"), undefined, repos);
	web = await webDirs();
	const hub = await startHub({
		config,
		web,
		tickets,
		runners: store,
		repos,
		scheduleMs: 100,
		// The Rho takes over at once (the FOX-56 grace is e2e-standby's).
		offlineGraceMs: 0,
		handshakeMs: 1500,
		log: (m) => hubLog.push(m),
	});
	server = hub.server;
	made = hub.made;
	relay = hub.relay;
	base = hub.base;
	http = hub.http;

	novaPaths = {
		configDir: join(tmp, "nova-config"),
		stateDir: join(tmp, "nova-state"),
	};
	rhoPaths = {
		configDir: join(tmp, "rho-config"),
		stateDir: join(tmp, "rho-state"),
	};
	deviceKey = await generateSigningKey();
	const devices = JSON.stringify([
		{ kid: deviceKey.kid, pub: deviceKey.pub, name: "phone", pairedAt: "x" },
	]);
	for (const p of [novaPaths, rhoPaths]) {
		await mkdir(p.configDir, { recursive: true, mode: 0o700 });
		await writeFile(join(p.configDir, "devices.json"), devices, {
			mode: 0o600,
		});
	}
	// Existing runner-key.json files (the same keys device pairing used).
	novaKey = await loadOrCreateRunnerKey(novaPaths.configDir);
	rhoKey = await loadOrCreateRunnerKey(rhoPaths.configDir);
	device = await DeviceClient.connect(
		`${base}/admin/ws`,
		await ownerHeaders(),
		deviceKey,
		[{ id: "nova", pub: novaKey.pub }],
	);
});

after(async () => {
	await closeBrowser();
	device?.close();
	for (const r of [...live]) await down(r);
	made.close();
	server.close();
	// Views may still be reloading after the last hint.
	await sleep(300);
	await rm(tmp, { recursive: true, force: true });
	await rm(web.distDir, { recursive: true, force: true });
});

/** What the Runner tab lists (it reads the same API). */
const pendingRows = async () => (await listing()).pending;
const pairedRows = async () => (await listing()).paired;

describe("runner identity by hub-side pairing (FOX-22)", () => {
	afterEach(() => settle());

	test("an unknown key on an empty table shows as pending in /admin with the code the runner logs; no start, no cmd, no ticket op meanwhile [FOX-22 AC1]", async () => {
		await reset();
		assert.deepEqual(store.list(), []);
		const id = mk("待核准時不派工");
		await toReady(id);
		const n = await up(makeRunner());
		const row = await waitFor(
			async () => (await pendingRows())[0],
			"pending row in /admin",
		);
		assert.equal(row.code, n.code);
		assert.equal(row.code, await runnerKeyCode(novaKey.pub));
		// FOX-106: the hint is the runner's RUNNER_NAME, else its host name.
		assert.equal(row.name, hostname(), "name hint");
		assert.ok(
			logOf(n).some((l) => l.includes(`pairing code ${row.code}`)),
			"runner log prints the same code",
		);
		assert.equal(n.hubState, "pending");
		// Nothing goes to it and nothing it sends counts.
		assert.equal(device.isOnline("nova"), false);
		// The hub says at once that no runner can take it (#44).
		const ack = await device.command("session.list", {}, 800);
		assert.equal(ack.ok, false);
		assert.match(ack.error ?? "", /No runner available/);
		await holds(async () => (await sessionsOf(novaPaths)) === 0, "no start");
		assert.equal(must(id).status, "ready");
		await assert.rejects(
			n.ticketCall(id, "00000000-0000-4000-8000-000000000000", "show", {}),
			/not approved/,
		);
		await down(n);
		await waitFor(async () => !(await pendingIn(novaKey.pub)), "pending gone");
		await waitFor(
			async () => (await pendingRows()).length === 0,
			"pending row gone in /admin",
		);
		assert.deepEqual(store.list(), [], "pending is never written to the DB");
	});

	test("approving it in /admin as nova with a name: that connection takes the NOVA slot at once (browser shows NOVA 在線), and after a restart it is online without approval [FOX-22 AC2]", async () => {
		await reset();
		const n = await up(makeRunner());
		const row = await waitFor(
			async () => (await pendingRows())[0],
			"pending row",
		);
		// FOX-106: a runner of its own, under a key-derived id.
		const rid = await approve(row.pub, "NOVA 桌機");
		await waitFor(() => device.isOnline(rid), "browser sees NOVA online");
		assert.equal(device.runner(rid)?.runnerPub, novaKey.pub);
		await waitFor(() => n.hubState === "paired", "runner told paired");
		await waitFor(
			async () => (await pairedRows())[0]?.name === "NOVA 桌機",
			"paired row",
		);
		const [paired] = await pairedRows();
		assert.equal(paired.online, true);
		assert.equal(paired.code, n.code);
		const ack = await device.command("session.list", {});
		assert.equal(ack.ok, true, ack.error ?? "");
		const rec = store.get(novaKey.pub);
		assert.equal(rec?.name, "NOVA 桌機");
		assert.ok(rec?.approvedAt);

		await down(n);
		await waitFor(() => !device.isOnline(rid), "offline");
		const again = await up(makeRunner());
		await waitFor(() => device.isOnline(rid), "online again, no approval");
		assert.equal(again.hubState, "paired");
		assert.deepEqual((await listing()).pending, []);
		assert.ok(
			logOf(again).some((l) => l.includes(`paired as ${rid} (NOVA 桌機)`)),
		);
	});

	test("a paired key comes online only with a correct signature; a bad one, one over another challenge, or a replay of an earlier connection's is closed and takes no slot [FOX-22 AC3]", async () => {
		await reset();
		store.add(novaKey.pub, "NOVA", "nova");
		// The right key, signing this connection's challenge: online.
		let firstSig = "";
		const good = await rawRunner(novaKey.pub, async (n) => {
			firstSig = await signRunnerAuth(novaKey, n);
			return firstSig;
		});
		await waitFor(() => good.state() === "paired", "good key paired");
		await waitFor(() => device.isOnline("nova"), "browser sees it");
		good.close();
		await waitFor(() => !device.isOnline("nova"), "offline");

		const attempts: [string, (n: string) => Promise<string>][] = [
			["garbage", async () => "AAAA"],
			["another key", (n) => signRunnerAuth(rhoKey, n)],
			["another challenge", () => signRunnerAuth(novaKey, "not-this-nonce")],
			["replay", async () => firstSig],
		];
		for (const [what, answer] of attempts) {
			const bad = await rawRunner(novaKey.pub, answer);
			assert.equal(await bad.closedP, 4001, what);
			assert.equal(bad.state(), undefined, `${what}: never paired`);
			assert.equal(device.isOnline("nova"), false, `${what}: no slot`);
			assert.equal(relay.runnerState("nova").online, false);
		}
		// The real runner still gets in.
		await up(makeRunner());
		await waitFor(() => device.isOnline("nova"), "real runner online");
	});

	test("an attacker who sends the paired runner's public key but cannot sign is refused, and the online runner is not replaced [FOX-22 AC4]", async () => {
		await reset();
		store.add(novaKey.pub, "NOVA", "nova");
		const n = await up(makeRunner());
		await waitFor(() => device.isOnline("nova"), "NOVA online");
		const fake = await generateSigningKey();
		const signsWrong = await rawRunner(novaKey.pub, (x) =>
			signRunnerAuth(fake, x),
		);
		const silent = await rawRunner(novaKey.pub, async () => undefined);
		assert.equal(await signsWrong.closedP, 4001);
		assert.equal(await silent.closedP, 4004, "no answer: handshake timeout");
		await holds(
			() =>
				device.isOnline("nova") &&
				n.hubConnected &&
				device.runner("nova")?.runnerPub === novaKey.pub,
			"NOVA stays",
			300,
		);
		assert.ok(
			!logOf(n).some((l) => l.includes("closed 4000")),
			"never replaced",
		);
		const ack = await device.command("session.list", {});
		assert.equal(ack.ok, true);
	});

	test("with nova and rho paired and online, revoking rho in /admin drops it at once, it comes back as pending, and nova still takes cmds and starts [FOX-22 AC5]", async () => {
		await reset();
		const n = await up(makeRunner());
		await waitFor(() => pendingIn(novaKey.pub), "nova pending");
		const nid = await approve(novaKey.pub, "NOVA");
		const p = await up(makeRunner({ role: "rho" }));
		await waitFor(() => pendingIn(rhoKey.pub), "rho pending");
		const pid = await approve(rhoKey.pub, "Rho");
		await waitFor(
			() => device.isOnline(nid) && device.runner(pid)?.online,
			"both online",
		);
		const rhoRow = await waitFor(
			async () => (await pairedRows()).find((r) => r.name === "Rho"),
			"Rho row",
		);
		assert.equal((await api("DELETE", `/${rhoRow.pub}`)).status, 200);
		await waitFor(
			() => !device.runner(pid)?.online,
			"browser sees the Rho drop",
		);
		await waitFor(
			() => logOf(p).some((l) => l.includes("closed 4002")),
			"rho closed as revoked",
		);
		assert.equal(store.get(rhoKey.pub), undefined);
		// Its reconnect lands in pending, with its code.
		const back = await waitFor(
			async () => (await pendingRows()).find((r) => r.code === p.code),
			"rho pending again",
		);
		assert.ok(back);
		await waitFor(() => p.hubState === "pending", "rho told pending");
		// NOVA untouched.
		assert.equal(device.isOnline(nid), true);
		assert.ok(!logOf(n).some((l) => /closed 40/.test(l)));
		assert.equal((await device.command("session.list", {})).ok, true);
		const id = mk("撤銷 Rho 後 NOVA 照常開工");
		await toReady(id);
		await started(id);
		assert.equal(must(id).ranOn, nid);
	});

	test("with nova and rho paired, cmds reach only the nova role and a start taken by the rho role sets ranOn = rho, by the pairing role and not the token CN [FOX-22 AC6]", async () => {
		await reset();
		store.add(novaKey.pub, "NOVA", "nova");
		store.add(rhoKey.pub, "Rho", "rho");
		// Swapped old CNs: the token says nothing about the slot.
		const n = await up(makeRunner({ cn: OLD_RHO_CN }));
		const p = await up(makeRunner({ role: "rho", cn: OLD_NOVA_CN }));
		await waitFor(
			() => device.isOnline("nova") && device.runner("rho")?.online,
			"both online",
		);
		assert.equal(
			device.runner("nova")?.runnerPub,
			novaKey.pub,
			"NOVA slot = nova record",
		);
		const ack = await device.command("session.list", {});
		assert.equal(ack.ok, true, ack.error ?? "");
		assert.ok(
			!logOf(p).some((l) => l.startsWith("refused session.list")),
			"the Rho got no cmd",
		);
		// NOVA off: the scheduler's start goes to the rho role.
		await down(n);
		await waitFor(() => !device.isOnline("nova"), "NOVA offline");
		const id = mk("Rho 角色開工");
		await toReady(id);
		await started(id);
		assert.equal(must(id).ranOn, "rho");
	});

	test("hub env with only ACCESS_AUD_RUNNER starts and lets any runner-app CN into pairing; other tokens or paths are 403; the old CN envs only warn and give no slot [FOX-22 AC7]", async () => {
		await reset();
		// Only ACCESS_AUD_RUNNER: no warnings, no CN in the config.
		const quiet: string[] = [];
		const cfg = loadConfig(
			{
				OWNER_EMAILS: OWNER,
				ACCESS_TEAM_DOMAIN: TEAM,
				ACCESS_AUD_HUB: "aud-hub",
				ACCESS_AUD_ADMIN: "aud-admin",
				ACCESS_AUD_RUNNER: "aud-runner",
			},
			(m) => quiet.push(m),
		);
		assert.deepEqual(quiet, []);
		assert.deepEqual(cfg.runner, { aud: "aud-runner" });
		// This hub was started with the old env: warned, started anyway.
		assert.equal(configWarnings.length, 1);
		assert.match(configWarnings[0], /RUNNER_TOKEN_CN is no longer used/);

		// Any CN on the runner app reaches the handshake, unknown keys go pending.
		const keys = [];
		for (const cn of ["someone.access", OLD_NOVA_CN, OLD_RHO_CN]) {
			const k = await generateSigningKey();
			keys.push(k);
			const r = await rawRunner(k.pub, (x) => signRunnerAuth(k, x), cn);
			await waitFor(() => r.state() === "pending", `${cn}: pending`);
			r.close();
		}
		assert.equal(
			device.isOnline("nova"),
			false,
			"the old NOVA CN gave no slot",
		);
		assert.equal(
			device.runner("rho")?.online ?? false,
			false,
			"nor the old Rho CN",
		);
		assert.deepEqual(store.list(), [], "and no automatic pairing");

		// Not the runner app, or another path: 403.
		const status = async (path: string, headers: Record<string, string>) =>
			(await fetch(`${http}${path}`, { headers })).status;
		for (const aud of ["aud-hub", "aud-admin"])
			assert.equal(
				await status("/runner/ws", {
					"Cf-Access-Jwt-Assertion": await jwt({ email: OWNER }, aud),
				}),
				403,
				aud,
			);
		for (const path of ["/", "/admin", "/admin/api/runners", "/runner"])
			assert.equal(await status(path, await runnerHeaders()), 403, path);
	});

	test("two runners paired as nova: B passing its challenge takes the slot and A is dropped, both stay on the table, and revoking A leaves B [FOX-22 AC8]", async () => {
		// FOX-106: there are no slots: two records are two runners, both
		// online at once; neither drops the other, and revoking A leaves B.
		await reset();
		const bPaths = {
			configDir: join(tmp, "b-config"),
			stateDir: join(tmp, "b-state"),
		};
		await mkdir(bPaths.configDir, { recursive: true, mode: 0o700 });
		const bKey = await loadOrCreateRunnerKey(bPaths.configDir);
		store.add(novaKey.pub, "A", "nova");
		store.add(bKey.pub, "B", "b");
		const a = await up(makeRunner());
		const b = await up(makeRunner({ paths: bPaths }));
		await waitFor(
			() => device.isOnline("nova") && device.isOnline("b"),
			"A and B online",
		);
		await holds(
			() => !logOf(a).some((l) => l.includes("closed 4000")),
			"A is not dropped",
			400,
		);
		const l = await listing();
		assert.deepEqual(l.paired.map((r) => [r.name, r.online]).sort(), [
			["A", true],
			["B", true],
		]);
		assert.equal((await api("DELETE", `/${novaKey.pub}`)).status, 200);
		await holds(() => device.isOnline("b") && b.hubConnected, "B stays", 400);
		assert.ok(!logOf(b).some((x) => /closed 40/.test(x)));
		await down(a);
	});

	test("with 4 pending and a paired runner online, a 5th unknown key is refused and not listed; the paired one still comes online; when a pending one leaves, a new one fits [FOX-22 AC9]", async () => {
		await reset();
		store.add(novaKey.pub, "NOVA", "nova");
		const n = await up(makeRunner());
		await waitFor(() => device.isOnline("nova"), "NOVA online");
		const keys = await Promise.all(
			Array.from({ length: 5 }, () => generateSigningKey()),
		);
		const pend = [];
		for (const k of keys.slice(0, 4)) {
			const r = await rawRunner(k.pub, (x) => signRunnerAuth(k, x));
			await waitFor(() => r.state() === "pending", "pending");
			pend.push(r);
		}
		await waitFor(
			async () => (await pendingRows()).length === 4,
			"4 pending rows",
		);
		const fifth = await rawRunner(keys[4].pub, (x) =>
			signRunnerAuth(keys[4], x),
		);
		assert.equal(await fifth.closedP, 4003);
		const code5 = await runnerKeyCode(keys[4].pub);
		const rows = await pendingRows();
		assert.equal(rows.length, 4);
		assert.ok(!rows.some((r) => r.code === code5), "5th not listed");
		assert.ok(!(await pendingIn(keys[4].pub)));
		// The paired runner is not held back by the cap: restart it.
		await down(n);
		await waitFor(() => !device.isOnline("nova"), "NOVA offline");
		await up(makeRunner());
		await waitFor(() => device.isOnline("nova"), "NOVA back with 4 pending");
		// One pending leaves: gone from the list; the 5th now fits.
		const gone = await runnerKeyCode(keys[0].pub);
		pend[0].close();
		await waitFor(async () => {
			const rows = await pendingRows();
			return rows.length === 3 && !rows.some((r) => r.code === gone);
		}, "left the list");
		const retry = await rawRunner(keys[4].pub, (x) =>
			signRunnerAuth(keys[4], x),
		);
		await waitFor(() => retry.state() === "pending", "5th pending now");
		await waitFor(
			async () => (await pendingRows()).some((r) => r.code === code5),
			"listed",
		);
		for (const r of [...pend.slice(1), retry]) r.close();
	});
});

describe("the web UI in headless Chromium (tickets #24, #23, #25)", () => {
	/** A browser test: without Chromium it fails with the install command. */
	const btest = (name: string, fn: () => Promise<void>) =>
		test(name, async () => {
			await launchBrowser();
			await fn();
		});
	let built: Promise<void> | undefined;
	let admin: AdminPage | undefined;
	/** A new browser profile on /admin (the previous one is closed). */
	async function freshAdmin() {
		built ??= buildWeb(web);
		await built;
		await admin?.context.close();
		admin = await openAdmin(http, () => ownerHeaders(3600));
		return admin;
	}
	/** The page AC2 paired. */
	function paired() {
		assert.ok(admin, "a page paired by the #24 AC2 test");
		return admin;
	}
	const pendingRow = (code: string) =>
		paired().page.locator("li.runner.pending").filter({ hasText: code });
	const pairedRow = (name: string) =>
		paired().page.locator("article.runner-card").filter({ hasText: name });
	/** The card's own online line (FOX-165: the Details dialog has another). */
	const onlineOn = (card: Locator) =>
		card.locator("span.runner-online", { hasText: /^online$/ });
	let rho: Runner | undefined;
	const headerSays = (a: AdminPage, text: string) =>
		a.page
			.locator("fox-app header .status")
			.getByText(text, { exact: true })
			.waitFor();

	after(async () => {
		await admin?.context.close();
	});

	btest(
		"/admin built and served by a test hub shows fox-app in Chromium with no console error or CSP violation; the unpaired page shows fox-runners too [FOX-24 AC1] [FOX-23 AC4]",
		async () => {
			await reset();
			const a = await freshAdmin();
			await a.page.locator("fox-app").waitFor({ state: "attached" });
			await a.page
				.getByRole("heading", {
					name: "This browser is not paired with the runner yet",
				})
				.waitFor();
			await headerSays(a, "No runner");
			// The runner list sits under the pair card, as the custom element.
			const list = a.page.locator("fox-app main > fox-runners");
			await list.getByRole("heading", { name: "Runners" }).waitFor();
			assert.equal(
				await a.page.evaluate(() => !!customElements.get("fox-runners")),
				true,
			);
			assert.equal(
				await list.evaluate((e) => {
					const c = customElements.get("fox-runners");
					return !!c && e instanceof c;
				}),
				true,
				"upgraded",
			);
			// Nothing paired or waiting: only the 「沒有…」 line takes room
			// (FOX-105: the pending list is in the closed Add runner panel).
			await list.getByText("No paired runners yet").waitFor();
			assert.equal(await list.locator("article.runner-card").count(), 0);
			assert.equal(
				await list
					.locator("div.add-runner-panel")
					.evaluate((e) => getComputedStyle(e).display),
				"none",
			);
			await a.page.waitForLoadState("networkidle");
			// The stylesheet was let in by the CSP and applied.
			assert.notEqual(
				await a.page
					.locator("fox-app")
					.evaluate((e) => getComputedStyle(e).display),
				"inline",
			);
			await sleep(300);
			assert.deepEqual(a.errors, []);

			// The watcher does see CSP violations: an inline script is refused.
			const probe = await openAdmin(http, () => ownerHeaders(3600));
			await probe.page.locator("fox-app").waitFor({ state: "attached" });
			await probe.page.addScriptTag({ content: "void 0" }).catch(() => {});
			await waitFor(
				() => probe.errors.some((e) => /Content Security Policy/.test(e)),
				"CSP violation reported",
			);
			await probe.context.close();
		},
	);

	btest(
		"a fresh browser profile pairs on the page with the NOVA terminal: it turns paired and shows the tab bar [FOX-24 AC2]",
		async () => {
			await reset();
			store.add(novaKey.pub, "NOVA", "nova");
			await up(makeRunner());
			const a = await freshAdmin();
			await headerSays(a, "NOVA online");
			assert.equal(await a.page.locator("nav.tabs").isVisible(), false);
			await pairInPage(a.page, controlSocket(novaPaths), "Playwright 電腦");
			const tabs = a.page.locator("nav.tabs");
			await tabs.waitFor({ state: "visible" });
			assert.deepEqual(
				await tabs
					.getByRole("link")
					.evaluateAll((l) => l.map((b) => b.ariaLabel)),
				[
					"Chat",
					"Tickets",
					"Runners",
					"Daily tests",
					"Usage",
					"Repos",
					"Concepts",
				],
			);
			assert.equal(
				await a.page.getByRole("button", { name: "Pair" }).count(),
				0,
				"pair card gone",
			);
			// The runner now trusts this browser's key: a reload stays paired.
			await a.page.reload();
			await tabs.waitFor({ state: "visible" });
			await headerSays(a, "NOVA online");
			// The 工單 tab's NOVA line says so too.
			await tabs.getByRole("link", { name: "Tickets", exact: true }).click();
			await a.page
				.locator("fox-ticket-list div.autostart")
				.filter({ hasText: /^NOVA: online/ })
				.waitFor();
			assert.deepEqual(a.errors, []);
		},
	);

	btest(
		"paired, with an unknown runner connected: the Runner tab is a fox-runners element listing it as pending with its pairing code [FOX-24 AC3] [FOX-23 AC1]",
		async () => {
			const { page } = paired();
			rho = await up(makeRunner({ role: "rho" }));
			await waitFor(() => pendingIn(rhoKey.pub), "rho pending at the hub");
			await page
				.locator("nav.tabs")
				.getByRole("link", { name: "Runners", exact: true })
				.click();
			const row = pendingRow(rho.code);
			await row.waitFor();
			assert.equal(
				await page.evaluate(() => !!customElements.get("fox-runners")),
				true,
			);
			const host = page.locator("fox-app main > fox-runners");
			assert.equal(await host.count(), 1);
			assert.equal(await host.locator("li.runner.pending").count(), 1);
			assert.equal(
				await host.evaluate((e) => getComputedStyle(e).display),
				"grid",
				"looks as before: .pane.new on the host",
			);
			assert.equal(await row.locator(".runner-code").textContent(), rho.code);
			assert.equal(rho.code, await runnerKeyCode(rhoKey.pub));
			assert.match(
				(await row.textContent()) ?? "",
				new RegExp(hostname()),
				"name hint",
			);
		},
	);

	btest(
		"typing a name in fox-runners while the hub pushes a runners change (another runner connects): the text and the focus stay in the field and the list shows the newcomer [FOX-23 AC5]",
		async () => {
			assert.ok(rho, "the pending runner of #23 AC1");
			const { page } = paired();
			const row = pendingRow(rho.code);
			const name = row.getByLabel("Name");
			await name.click();
			await name.press("ControlOrMeta+a");
			await name.press("Backspace");
			await page.keyboard.type("Rho 測");
			// Mark the node: a rebuilt row would have a new one.
			await name.evaluate((e) => {
				(e as unknown as { foxMark: boolean }).foxMark = true;
			});
			const k = await generateSigningKey();
			const other = await rawRunner(k.pub, (x) => signRunnerAuth(k, x));
			await waitFor(() => other.state() === "pending", "newcomer pending");
			const code = await runnerKeyCode(k.pub);
			await pendingRow(code).waitFor();
			const focus = await page.evaluate(() => {
				const a = document.activeElement as
					| (HTMLInputElement & { foxMark?: boolean })
					| null;
				return { mark: a?.foxMark === true, value: a?.value };
			});
			assert.deepEqual(focus, { mark: true, value: "Rho 測" });
			// Typing goes on in the same field.
			await page.keyboard.type("試機");
			assert.equal(await name.inputValue(), "Rho 測試機");
			// And once more as the newcomer leaves.
			other.close();
			await pendingRow(code).waitFor({ state: "detached" });
			assert.equal(
				await page.evaluate(
					() => (document.activeElement as { foxMark?: boolean })?.foxMark,
				),
				true,
			);
			assert.equal(await name.inputValue(), "Rho 測試機");
			assert.deepEqual(paired().errors, []);
		},
	);

	btest(
		"in fox-runners, choosing a role, typing a name and pressing 核准 moves it to 已配對, online [FOX-24 AC4] [FOX-23 AC2]",
		async () => {
			// FOX-106: no role; the name alone makes it a runner of its own.
			assert.ok(rho, "the pending runner of #24 AC3");
			const row = pendingRow(rho.code);
			await row.getByLabel("Name").fill("Rho 測試機");
			await row.getByRole("button", { name: "Approve" }).click();
			const done = pairedRow("Rho 測試機");
			await onlineOn(done).waitFor();
			await row.waitFor({ state: "detached" });
			assert.match((await done.textContent()) ?? "", new RegExp(rho.code));
			const rec = store.get(rhoKey.pub);
			assert.equal(rec?.name, "Rho 測試機");
			assert.equal(await done.getAttribute("data-runner"), rec?.id);
			await waitFor(() => rho?.hubState === "paired", "runner told paired");
			await waitFor(
				() => device.runner(rec?.id ?? "")?.online,
				"Rho runner online",
			);
			assert.deepEqual(paired().errors, []);
		},
	);

	btest(
		"in fox-runners, pressing 撤銷 on an approved runner removes it from the list and closes its connection [FOX-24 AC5] [FOX-23 AC3]",
		async () => {
			const r = rho;
			assert.ok(r, "the runner approved in #24 AC4");
			const row = pairedRow("Rho 測試機");
			// Revoke is in the card's Details dialog (FOX-165).
			const details = await runnerDetails(row);
			await details.getByRole("button", { name: "Revoke" }).click();
			// Asks first since FOX-91.
			await details.getByRole("button", { name: "Confirm revoke" }).click();
			await row.waitFor({ state: "detached" });
			await waitFor(
				() => logOf(r).some((l) => l.includes("closed 4002")),
				"its connection closed as revoked (4002)",
			);
			assert.equal(store.get(rhoKey.pub), undefined);
			await waitFor(
				() => !device.runners.some((x) => x.name === "Rho 測試機" && x.online),
				"Rho runner offline",
			);
			// NOVA is untouched and still listed.
			await onlineOn(pairedRow("NOVA")).waitFor();
			assert.equal(await row.count(), 0);
			// The page follows the hub's runners hint with no click: the revoked
			// runner reconnects into 待核准, and leaves it when it stops.
			await pendingRow(r.code).waitFor();
			await down(r);
			await pendingRow(r.code).waitFor({ state: "detached" });
			assert.deepEqual(paired().errors, []);
		},
	);

	// ---- FOX-25: the pair page and the 全部關閉 review as elements ----

	/** NOVA for the #25 tests: its key, a fresh state dir (no sessions or worktrees from above). */
	const paths25 = () => ({
		configDir: novaPaths.configDir,
		stateDir: join(tmp, "nova-state-25"),
	});
	const sessionList = async () =>
		(
			await device.request<{ sessions: SessionInfo[] }, "session.list">(
				"session.list",
				{},
			)
		).sessions;
	const inspectAll = async () =>
		(
			await device.request<SessionInspect, "session.inspect">(
				"session.inspect",
				{},
			)
		).items;
	const stateOf = async (id: string) =>
		(await inspectAll()).find((i) => i.sessionId === id)?.state;
	const runningOf = async (id: string) =>
		(await sessionList()).find((s) => s.sessionId === id)?.running;
	async function createSession(prompt: string, extra = {}) {
		const r = await device.request<{ sessionId: string }, "session.create">(
			"session.create",
			{ cwd: repo.nova, prompt, ...extra },
		);
		return r.sessionId;
	}
	const inState = (id: string, state: string) =>
		waitFor(async () => (await stateOf(id)) === state, `${id} ${state}`);
	const review = () => paired().page.locator("fox-app main fox-close-review");
	async function openReview() {
		await paired()
			.page.locator("nav.sessions")
			.getByRole("button", { name: "Close all…" })
			.click();
		await review()
			.getByRole("button", { name: /^Close \d/ })
			.waitFor();
	}
	async function finishReview() {
		await review()
			.getByRole("button", { name: /^(Done|Cancel)$/ })
			.click();
		await review().waitFor({ state: "detached" });
	}
	const rowOf = (id: string) => review().locator(`li[data-session="${id}"]`);

	btest(
		"an unpaired browser on /admin shows fox-pair with fox-runners under it; once paired fox-pair is gone and the tab bar shows [FOX-25 AC1]",
		async () => {
			await reset();
			store.add(novaKey.pub, "NOVA", "nova");
			await up(makeRunner({ paths: paths25() }));
			const a = await freshAdmin();
			const pairEl = a.page.locator("fox-app main > fox-pair");
			await pairEl
				.getByRole("heading", {
					name: "This browser is not paired with NOVA yet",
				})
				.waitFor();
			assert.equal(
				await pairEl.evaluate((e) => {
					const c = customElements.get("fox-pair");
					return !!c && e instanceof c;
				}),
				true,
				"upgraded",
			);
			await a.page.locator("fox-app main > fox-pair + fox-runners").waitFor();
			assert.equal(await a.page.locator("nav.tabs").isVisible(), false);
			// NOVA comes online after the page loaded: the card follows in place.
			await headerSays(a, "NOVA online");
			await waitFor(
				() => pairEl.getByRole("button", { name: "Pair" }).isEnabled(),
				"開始配對 enabled",
			);
			assert.equal(
				await pairEl.getByText("NOVA offline", { exact: false }).isVisible(),
				false,
			);
			// While the code shows, the card stands alone (no runner list), as before.
			await a.page.evaluate(() => {
				const w = window as unknown as { foxSeen: boolean[] };
				w.foxSeen = [];
				new MutationObserver(() => {
					if (document.querySelector("fox-pair .code"))
						w.foxSeen.push(!!document.querySelector("main > fox-runners"));
				}).observe(document.body, { childList: true, subtree: true });
			});
			await pairInPage(a.page, controlSocket(paths25()), "Playwright #25");
			const seen = await a.page.evaluate(
				() => (window as unknown as { foxSeen: boolean[] }).foxSeen,
			);
			assert.ok(seen.length > 0, "the code was shown");
			assert.ok(
				seen.every((x) => !x),
				"no runner list next to the code",
			);
			const tabs = a.page.locator("nav.tabs");
			await tabs.waitFor({ state: "visible" });
			assert.deepEqual(
				await tabs
					.getByRole("link")
					.evaluateAll((l) => l.map((b) => b.ariaLabel)),
				[
					"Chat",
					"Tickets",
					"Runners",
					"Daily tests",
					"Usage",
					"Repos",
					"Concepts",
				],
			);
			await pairEl.waitFor({ state: "detached" });
			assert.equal(await a.page.locator("fox-pair").count(), 0);
			assert.deepEqual(a.errors, []);
		},
	);

	btest(
		"two idle sessions: 全部關閉… shows fox-close-review listing exactly those two; 確認 closes both [FOX-25 AC2]",
		async () => {
			await waitFor(
				() => device.isOnline("nova"),
				"NOVA online for the device",
			);
			assert.deepEqual(await inspectAll(), [], "a fresh runner: nothing yet");
			const a = await createSession("閒置一");
			const b = await createSession("閒置二");
			await inState(a, "idle");
			await inState(b, "idle");
			await openReview();
			const rows = review().locator("li");
			assert.equal(await rows.count(), 2);
			assert.deepEqual(
				(
					await rows.evaluateAll((ls) =>
						ls.map((l) => (l as HTMLElement).dataset.session ?? ""),
					)
				).sort(),
				[a, b].sort(),
			);
			for (const [id, title] of [
				[a, "閒置一"],
				[b, "閒置二"],
			]) {
				assert.equal(await rowOf(id).locator("strong").textContent(), title);
				assert.match((await rowOf(id).textContent()) ?? "", /Idle/);
			}
			assert.equal(
				await review().evaluate((e) => getComputedStyle(e).display),
				"grid",
				"looks as before: .pane.new on the host",
			);
			await review().getByRole("button", { name: "Close 2" }).click();
			await review().getByText('Closed "閒置一"', { exact: true }).waitFor();
			await review().getByText('Closed "閒置二"', { exact: true }).waitFor();
			assert.equal(await runningOf(a), false);
			assert.equal(await runningOf(b), false);
			await finishReview();
			assert.deepEqual(paired().errors, []);
		},
	);

	btest(
		"an idle and a running session: 確認 closes the idle one and skips the running one, which is still there and running [FOX-25 AC3]",
		async () => {
			const a = await createSession("閒置三");
			// A turn in flight; it ends by itself after the test.
			const b = await createSession("SLEEP 12000");
			await inState(a, "idle");
			await inState(b, "busy");
			await openReview();
			assert.equal(await review().locator("li").count(), 2);
			assert.match((await rowOf(b).textContent()) ?? "", /Running/);
			assert.equal(
				await rowOf(b).evaluate((e) => e.classList.contains("warn")),
				true,
			);
			await review().getByRole("button", { name: "Close 1" }).click();
			await review().getByText('Closed "閒置三"', { exact: true }).waitFor();
			await review()
				.getByText('Skipped "SLEEP 12000": Running', { exact: true })
				.waitFor();
			assert.equal(await runningOf(a), false);
			assert.equal(await runningOf(b), true);
			assert.equal(await stateOf(b), "busy");
			// The page's list still shows it.
			await paired()
				.page.locator("nav.sessions button.session")
				.filter({ hasText: "SLEEP 12000" })
				.filter({ hasText: "Running" })
				.waitFor();
			await finishReview();
			assert.deepEqual(paired().errors, []);
		},
	);

	btest(
		"a session whose worktree has an uncommitted file: its fox-close-review row says so and lists the file [FOX-25 AC4]",
		async () => {
			const id = await createSession("髒的 worktree", { worktree: {} });
			const s = await waitFor(async () => {
				const x = (await sessionList()).find((y) => y.sessionId === id);
				return x && !x.setup && x.worktree ? x : undefined;
			}, "worktree ready");
			await inState(id, "idle");
			await writeFile(join(s.worktree?.path ?? "", "dirty.txt"), "x\n");
			await openReview();
			const row = rowOf(id);
			await row.waitFor();
			assert.equal(
				await row.evaluate((e) => e.classList.contains("warn")),
				true,
			);
			assert.match((await row.textContent()) ?? "", /1 uncommitted file\b/);
			assert.match(
				(await row.locator("pre.dirty").textContent()) ?? "",
				/\?\? dirty\.txt/,
			);
			await finishReview();
			assert.deepEqual(paired().errors, []);
		},
	);
});
