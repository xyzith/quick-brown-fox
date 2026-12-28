/**
 * FOX-6 end to end: a real hub with two runner slots (NOVA and Rho, each
 * runner key paired with its role, FOX-22), a NOVA runner and a Rho runner (role "rho", own
 * state dir and runner key, devices.json copied from NOVA), DeviceClient as
 * the browser, the 工單 tab in headless Chromium (paired with NOVA before
 * it goes down), fake claude. Every
 * repo is a temp dir; one repo list (paths under each runner's home,
 * tmp/nova and tmp/rho) serves the hub and both runners.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
	type RunnerId,
	resetText,
	type SigningKey,
	type Ticket,
} from "@fox/shared";
import WebSocket from "ws";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import { buildWeb, closeBrowser, webDirs } from "./fixtures/browser.ts";
import { connectDevice, startHub, type TestHub } from "./fixtures/hub.ts";
import {
	detailSub,
	openTicket as openTicketIn,
	pairedPage,
	reloadTickets,
	runnerRows,
} from "./fixtures/tickets-ui.ts";
import { git, gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const NOVA_CN = "nova-runner.access";
const RHO_CN = "rho-runner.access";
const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

/** `f` stays true for `ms` (the scheduler ticks every 100ms). */
async function holds(
	f: () => boolean | Promise<boolean>,
	what: string,
	ms = 600,
) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(20))
		assert.ok(await f(), what);
}

/** A clone of `up` at `dir` whose only remote is fox-sync. */
function syncClone(up: string, dir: string) {
	execFileSync("git", ["clone", "-q", "-o", "fox-sync", up, dir]);
	git(dir, "config", "user.email", "t@example.invalid");
	git(dir, "config", "user.name", "t");
}

function commit(dir: string, msg: string) {
	execFileSync("sh", ["-c", `echo ${msg} >> a.txt`], { cwd: dir });
	git(dir, "commit", "-qam", msg);
	return git(dir, "rev-parse", "HEAD");
}

const runnerHeaders = async (cn: string) => ({
	"Cf-Access-Jwt-Assertion": await jwt({ common_name: cn }, "aud-runner"),
});

let tmp: string;
let base: string;
let server: TestHub["server"];
let made: TestHub["made"];
let relay: Relay;
let tickets: TicketStore;
let deviceKey: SigningKey;
let device: DeviceClient;
let novaPaths: RunnerPaths;
let rhoPaths: RunnerPaths;
let nova: Runner | undefined;
let rho: Runner | undefined;
const novaLog: string[] = [];
const rhoLog: string[] = [];
/** NOVA path and Rho clone per listed repo. */
const dirs = {} as Record<
	"fox" | "other" | "synced" | "old" | "up" | "nopi",
	{ nova: string; rho: string }
>;
let repos: Repo[];
const runners = new RunnerStore(":memory:");

function makeRunner(
	role: "nova" | "rho",
	o: { claudeBin?: string; paths?: RunnerPaths; hubUrl?: string } = {},
) {
	const log = role === "rho" ? rhoLog : novaLog;
	return new Runner({
		paths: o.paths ?? (role === "rho" ? rhoPaths : novaPaths),
		repos,
		home: join(tmp, role),
		hubUrl: o.hubUrl ?? `${base}/runner/ws`,
		hubHeaders: () => runnerHeaders(role === "rho" ? RHO_CN : NOVA_CN),
		claude: o.claudeBin
			? { bin: o.claudeBin }
			: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m) => log.push(m),
		replacedDelayMs: 500,
		selfCheckIntervalMs: 150,
	});
}

async function novaUp() {
	if (nova) return nova;
	nova = makeRunner("nova");
	await nova.start();
	await waitFor(() => device.isOnline("nova"), "browser sees NOVA online");
	return nova;
}
async function novaDown() {
	if (!nova) return;
	await nova.stop();
	nova = undefined;
	await waitFor(() => !device.isOnline("nova"), "browser sees NOVA offline");
}
async function rhoUp(o: { claudeBin?: string } = {}) {
	if (rho) return rho;
	rho = makeRunner("rho", o);
	await rho.start();
	await waitFor(
		() => device.runner("rho")?.online,
		"browser sees the Rho online",
	);
	return rho;
}
async function rhoDown() {
	if (!rho) return;
	await rho.stop();
	rho = undefined;
	await waitFor(
		() => device.runner("rho") && !device.runner("rho")?.online,
		"browser sees Rho offline",
	);
}

/** Sessions ever created by that runner (a dir is made before claude spawns). */
const sessionsOf = async (p: RunnerPaths) =>
	(await readdir(join(p.stateDir, "sessions")).catch(() => [])).length;
const mentions = (log: string[], id: number) =>
	log.some((l) => new RegExp(`\\bticket FOX-${id}\\b`).test(l));

const must = (id: number) => tickets.get(id) as Ticket;
/** A listed repo's name by its NOVA clone (tickets store names, FOX-59). */
const nameOf = (novaDir: string) =>
	(repos.find((r) => join(tmp, "nova", r.path) === novaDir) as Repo).name;
const mk = (title: string, novaDir: string) =>
	tickets.create(
		{
			title,
			repo: nameOf(novaDir),
			story: `身為擁有者，我想要${title}。`,
			acceptance: ["照做"],
		},
		"user",
	).id;
/** 核准 / 退回重做 / 解除卡點: the paired device signs a fresh grant. */
async function toReady(id: number) {
	tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await device.authorize(must(id)),
	);
}
/**
 * The ticket is running on a session other than `not`, that session's claude
 * started (the hub hears of a start before the session is made, #54);
 * resolves to it.
 */
const started = (id: number, not?: string) =>
	waitFor(async () => {
		const t = tickets.get(id);
		const sid = t?.sessions.at(-1);
		if (t?.status !== "running" || !sid || sid === not) return undefined;
		const p = t.ranOn === "rho" ? rhoPaths : novaPaths;
		const out = await readFile(
			join(p.stateDir, "sessions", sid, "out.jsonl"),
			"utf8",
		).catch(() => "");
		return out && sid;
	}, `ticket ${id} running`);
const blocked = (id: number) =>
	waitFor(() => {
		const t = tickets.get(id);
		return t?.status === "blocked" && t;
	}, `ticket ${id} blocked`);
/** The manager hands in: the ticket leaves running. */
const handIn = (id: number, sid: string) =>
	tickets.sessionOp(id, sid, "status", { status: "review" });
/** Nothing ready or running is left for the next test. */
function settle() {
	for (const t of tickets.list())
		if (["ready", "running", "blocked"].includes(t.status))
			tickets.setStatusByUser(t.id, "cancelled");
}

async function initOf(p: RunnerPaths, sid: string) {
	return waitFor(async () => {
		const out = await readFile(
			join(p.stateDir, "sessions", sid, "out.jsonl"),
			"utf8",
		).catch(() => "");
		if (!out) return undefined;
		return JSON.parse(out.split("\n")[0]) as { argv: string[] };
	}, `init line of ${sid}`);
}

let web: Awaited<ReturnType<typeof webDirs>>;
const ticketsPage = pairedPage(
	() => base.replace(/^ws:/, "http:"),
	ownerHeaders,
	() => controlSocket(novaPaths),
);
const page = async () => (await ticketsPage()).page;
/** The NOVA and Rho lines over the 工單 list (the page is reloaded first). */
async function rows() {
	const p = await page();
	await reloadTickets(p);
	return runnerRows(p);
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-rho-"));
	for (const k of ["fox", "other", "synced", "old", "up", "nopi"] as const)
		dirs[k] = {
			nova: join(tmp, "nova", "work", k),
			rho: join(tmp, "rho", "work", k),
		};
	await gitRepo(dirs.fox.nova);
	await gitRepo(dirs.fox.rho);
	await gitRepo(dirs.other.nova);
	// The Rho's other-repo clone: a git repo with no .fox scripts.
	await gitRepo(dirs.other.rho);
	await gitRepo(dirs.old.nova);
	await gitRepo(dirs.nopi.nova); // listed, but no Rho clone (#46)
	await gitRepo(dirs.up.nova); // the fox-sync remote both clones point at
	syncClone(dirs.up.nova, dirs.synced.nova);
	syncClone(dirs.up.nova, dirs.synced.rho);
	// Each runner's self-check wants fox-sync on its clone (FOX-59): NOVA's
	// point at themselves, the Rho's at NOVA's.
	for (const k of ["fox", "other", "nopi"] as const)
		git(dirs[k].nova, "remote", "add", "fox-sync", dirs[k].nova);
	for (const k of ["fox", "other"] as const)
		git(dirs[k].rho, "remote", "add", "fox-sync", dirs[k].nova);
	// One entry per repo, the same place under each runner's home.
	repos = (
		[
			["fox", "fox"],
			["other-repo", "other"],
			["synced", "synced"],
			["nopi", "nopi"],
		] as const
	).map(([name, dir]) => ({ name, path: `work/${dir}` }));

	tickets = new TicketStore(join(tmp, "hub.db"), undefined, repos);
	web = await webDirs();
	await buildWeb(web);
	const hub = await startHub({
		web,
		tickets,
		runners,
		repos,
		scheduleMs: 100,
		// The Rho takes over at once (the FOX-56 grace is e2e-standby's).
		offlineGraceMs: 0,
	});
	server = hub.server;
	made = hub.made;
	relay = hub.relay;
	base = hub.base;

	// Paired on NOVA; the owner copied devices.json to the Rho (0600).
	deviceKey = await generateSigningKey();
	novaPaths = {
		configDir: join(tmp, "nova-config"),
		stateDir: join(tmp, "nova-state"),
	};
	rhoPaths = {
		configDir: join(tmp, "rho-config"),
		stateDir: join(tmp, "rho-state"),
	};
	const devices = JSON.stringify([
		{ kid: deviceKey.kid, pub: deviceKey.pub, name: "phone", pairedAt: "x" },
	]);
	for (const p of [novaPaths, rhoPaths]) {
		await mkdir(p.configDir, { recursive: true, mode: 0o700 });
		await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
		await writeFile(join(p.configDir, "devices.json"), devices, {
			mode: 0o600,
		});
	}
	// Both keys approved in /admin once (FOX-22).
	runners.add(
		(await loadOrCreateRunnerKey(novaPaths.configDir)).pub,
		"NOVA",
		"nova",
	);
	runners.add(
		(await loadOrCreateRunnerKey(rhoPaths.configDir)).pub,
		"Rho",
		"rho",
	);
	// NOVA's key first, so the browser can pin it as pairing would have.
	const first = makeRunner("nova");
	await first.start();
	const novaPub = first.pub;
	nova = first;
	device = await connectDevice(base, deviceKey, novaPub);
	// The page pairs while NOVA is up (pairing is NOVA's), then stays.
	await ticketsPage();
	await novaDown();
});

after(async () => {
	await closeBrowser();
	device?.close();
	await nova?.stop();
	await rho?.stop();
	made.close();
	server.close();
	await rm(tmp, { recursive: true, force: true });
	await rm(web.distDir, { recursive: true, force: true });
});

describe("Rho runner takes listed tickets while NOVA is off (FOX-6)", () => {
	// A failed test must not leave a ticket running for the next one.
	afterEach(() => settle());
	test("NOVA offline, Rho self-check OK: a other-repo ticket (no .fox scripts) starts on the Rho in its clone, running, detail shows 執行於 Rho [FOX-6 AC1]", async () => {
		await novaDown();
		const p = await rhoUp();
		// Only nopi has no Rho clone (listed for #46).
		assert.deepEqual(Object.keys(p.env?.repos ?? {}), ["nopi"]);
		assert.equal(p.env?.claude, undefined);
		const novas = await sessionsOf(novaPaths);
		const id = mk("Rho 上的 other-repo", dirs.other.nova);
		await toReady(id);
		const sid = await started(id);
		const t = must(id);
		assert.equal(t.ranOn, "rho");
		assert.equal(t.repo, "other-repo", "the ticket keeps its repo name");
		const meta = JSON.parse(
			await readFile(
				join(rhoPaths.stateDir, "sessions", sid, "meta.json"),
				"utf8",
			),
		);
		assert.equal(
			meta.worktree.repo,
			dirs.other.rho,
			"a worktree of the Rho clone",
		);
		const { argv } = await initOf(rhoPaths, sid);
		assert.doesNotMatch(
			argv[argv.indexOf("--append-system-prompt") + 1],
			/runs on the Rho/,
			"the same prompt as on NOVA (FOX-59)",
		);
		assert.equal(await sessionsOf(novaPaths), novas);
		const pg = await page();
		await openTicketIn(pg, id);
		assert.match(
			(await detailSub(pg).textContent()) ?? "",
			/^\S+ Running Light · .* · ran on Rho/,
		);
		handIn(id, sid);
		settle();
	});

	test("NOVA and Rho both online with auto-start on: the start goes to NOVA only, no claude on the Rho [FOX-6 AC2]", async () => {
		await novaUp();
		await rhoUp();
		// Online comes first; each runner's status (auto-start) right after.
		await waitFor(
			() =>
				device.runner("nova")?.autoStart === true &&
				device.runner("rho")?.autoStart === true,
			"both report auto-start on",
		);
		const rhos = await sessionsOf(rhoPaths);
		const novas = await sessionsOf(novaPaths);
		const id = mk("兩台都在", dirs.fox.nova);
		await toReady(id);
		const sid = await started(id);
		assert.equal(must(id).ranOn, "nova");
		assert.equal(await sessionsOf(novaPaths), novas + 1);
		await holds(
			async () => (await sessionsOf(rhoPaths)) === rhos,
			"no claude on the Rho",
		);
		assert.ok(!mentions(rhoLog, id), "the Rho never heard of it");
		handIn(id, sid);
		settle();
	});

	let ranOnRho: { id: number; sid: string };
	test("the Rho runs one (at its limit 1) and another is ready: it waits for the Rho; NOVA comes online, the Rho's goes on and the next goes to NOVA meanwhile [FOX-6 AC5] (per-runner limits since #54)", async () => {
		await novaDown();
		await rhoUp();
		const a = mk("Rho 先跑", dirs.fox.nova);
		await toReady(a);
		const sa = await started(a);
		assert.equal(must(a).ranOn, "rho");
		const b = mk("下一張", dirs.fox.nova);
		await toReady(b);
		const novas = await sessionsOf(novaPaths);
		const rhos = await sessionsOf(rhoPaths);
		await holds(
			async () =>
				must(b).status === "ready" && (await sessionsOf(rhoPaths)) === rhos,
			"the Rho is full: nothing new starts there",
		);
		await novaUp();
		const sb = await started(b);
		assert.equal(must(a).status, "running", "the Rho's ticket runs on");
		assert.ok(rho?.hubConnected, "the Rho is still connected");
		handIn(a, sa);
		assert.equal(must(b).ranOn, "nova");
		assert.equal(await sessionsOf(novaPaths), novas + 1);
		assert.equal(await sessionsOf(rhoPaths), rhos);
		handIn(b, sb);
		ranOnRho = { id: a, sid: sa };
		settle();
	});

	test("a ticket that ran on the Rho and is back to ready goes only to the Rho, even with NOVA online; with the Rho offline it stays ready [FOX-6 AC6]", async () => {
		await novaUp();
		await rhoUp();
		const { id } = ranOnRho;
		assert.equal(must(id).status, "review");
		const novas = await sessionsOf(novaPaths);
		const rhos = await sessionsOf(rhoPaths);
		await toReady(id); // 退回重做: the same Rho session goes on
		const s2 = await started(id);
		assert.equal(s2, ranOnRho.sid, "the ticket's session continues");
		assert.equal(await sessionsOf(rhoPaths), rhos);
		assert.equal(await sessionsOf(novaPaths), novas);
		assert.equal(must(id).ranOn, "rho");
		handIn(id, s2);

		await rhoDown();
		await toReady(id);
		await holds(() => must(id).status === "ready", "waits for the Rho", 800);
		assert.equal(await sessionsOf(novaPaths), novas, "NOVA gets no start");
		assert.ok(
			!novaLog.some((l) => l.startsWith(`auto-started ticket FOX-${id}:`)),
		);
		// The Rho back: it takes its ticket.
		await rhoUp();
		const s3 = await started(id);
		assert.equal(s3, ranOnRho.sid);
		assert.equal(await sessionsOf(rhoPaths), rhos);
		handIn(id, s3);
		settle();
	});

	test("both runners connect to the slots of their pairing roles; a reconnect of one leaves the other; a stranger key with either token takes no slot [FOX-6 AC8]", async () => {
		const n = await novaUp();
		const p = await rhoUp();
		const novaPub = n.pub;
		assert.notEqual(novaPub, p.pub, "each runner has its own key");
		assert.equal(device.runner("nova")?.runnerPub, novaPub);
		assert.equal(relay.runnerState("nova").online, true);
		assert.equal(relay.runnerState("rho").online, true);

		// NOVA reconnects: the Rho slot never drops.
		let rhoDropped = false;
		const watchRho = setInterval(() => {
			if (!relay.runnerState("rho").online) rhoDropped = true;
		}, 10);
		try {
			await novaDown();
			await novaUp();
		} finally {
			clearInterval(watchRho);
		}
		assert.equal(
			rhoDropped,
			false,
			"the Rho slot stayed while NOVA reconnected",
		);
		assert.equal(device.runner("nova")?.runnerPub, novaPub);
		// The Rho reconnects: NOVA's slot never drops.
		let novaDropped = false;
		const watchNova = setInterval(() => {
			if (!relay.runnerState("nova").online) novaDropped = true;
		}, 10);
		try {
			await rhoDown();
			await rhoUp();
		} finally {
			clearInterval(watchNova);
		}
		assert.equal(
			novaDropped,
			false,
			"the NOVA slot stayed while the Rho reconnected",
		);
		const p2 = rho as Runner;

		// A stranger key with either runner's token reaches the handshake
		// but takes no slot (FOX-22: the pairing role picks it, not the CN).
		for (const cn of [NOVA_CN, RHO_CN]) {
			const ws = new WebSocket(`${base}/runner/ws`, {
				headers: await runnerHeaders(cn),
			});
			await new Promise((res) => ws.once("open", res));
			ws.send(
				JSON.stringify({ t: "hello", runnerPub: "fake-pub", protocol: 1 }),
			);
			ws.send(JSON.stringify({ t: "auth", sig: "AAAA" }));
			await new Promise((res) => ws.once("close", res));
		}
		assert.equal(
			device.runner("nova")?.runnerPub,
			novaPub,
			"NOVA's slot untouched",
		);
		assert.ok(p2.hubConnected, "the Rho keeps its slot");
		assert.ok(nova?.hubConnected);
		settle();
	});

	test("fox-sync ahead: the runner fast-forwards the local base before it starts (NOVA and the Rho) [FOX-6 AC9]", async () => {
		await novaUp();
		await rhoUp();
		const head = commit(dirs.up.nova, "upstream-1");
		const id = mk("同步 NOVA", dirs.synced.nova);
		await toReady(id);
		const sid = await started(id);
		assert.equal(must(id).ranOn, "nova");
		assert.equal(git(dirs.synced.nova, "rev-parse", "main"), head);
		const ff = novaLog.indexOf(
			`ticket FOX-${id}: fast-forwarded main by 1 commit(s) from fox-sync`,
		);
		const go = await waitFor(() => {
			const i = novaLog.findIndex((l) =>
				l.startsWith(`auto-started ticket FOX-${id}:`),
			);
			return i !== -1 && i;
		}, "auto-started log line");
		assert.ok(ff !== -1 && ff < go, "synced before the manager started");
		handIn(id, sid);

		await novaDown();
		const head2 = commit(dirs.up.nova, "upstream-2");
		const id2 = mk("同步 Rho", dirs.synced.nova);
		await toReady(id2);
		const sid2 = await started(id2);
		assert.equal(must(id2).ranOn, "rho");
		assert.equal(git(dirs.synced.rho, "rev-parse", "main"), head2);
		assert.ok(
			rhoLog.includes(
				`ticket FOX-${id2}: fast-forwarded main by 2 commit(s) from fox-sync`,
			),
		);
		handIn(id2, sid2);
		settle();
	});

	test("local base and fox-sync diverged, or the fetch fails: no claude, blocked with the reason [FOX-6 AC9]", async () => {
		await novaUp();
		await rhoUp();
		commit(dirs.synced.nova, "local-only");
		commit(dirs.up.nova, "upstream-3");
		const novas = await sessionsOf(novaPaths);
		const id = mk("分歧", dirs.synced.nova);
		await toReady(id);
		const t = await blocked(id);
		assert.match(
			t.blocker?.need ?? "",
			/^Pre-start sync failed: local main and fox-sync diverged/,
		);
		assert.equal(await sessionsOf(novaPaths), novas, "no claude");

		await novaDown();
		git(dirs.synced.rho, "remote", "set-url", "fox-sync", join(tmp, "gone"));
		const rhos = await sessionsOf(rhoPaths);
		const id2 = mk("fetch 失敗", dirs.synced.nova);
		await toReady(id2);
		const t2 = await blocked(id2);
		assert.match(
			t2.blocker?.need ?? "",
			/^Pre-start sync failed: git fetch fox-sync failed/,
		);
		assert.equal(await sessionsOf(rhoPaths), rhos, "no claude");
		git(dirs.synced.rho, "remote", "set-url", "fox-sync", dirs.up.nova);
		settle();
	});

	test("Rho without claude: its status says why and the hub sends it nothing, NOVA offline too [FOX-6 AC10]", async () => {
		await novaDown();
		await rhoDown();
		const missing = join(tmp, "no", "claude");
		const broken = await rhoUp({ claudeBin: missing });
		const env = await waitFor(
			() =>
				device.runner("rho")?.env?.claude
					? device.runner("rho")?.env
					: undefined,
			"env.claude relayed",
		);
		assert.equal(
			env.claude,
			`claude not found (CLAUDE_BIN=${missing} does not exist)`,
		);
		assert.deepEqual(relay.runnerState("rho").env, broken.env);
		const rhos = await sessionsOf(rhoPaths);
		const id = mk("沒有 claude", dirs.fox.nova);
		await toReady(id);
		await holds(() => must(id).status === "ready", "stays ready", 800);
		assert.equal(await sessionsOf(rhoPaths), rhos);
		assert.ok(!mentions(rhoLog, id), "no start reached the Rho");
		await waitFor(
			async () =>
				(await rows()).some(
					(r) =>
						r.rho &&
						r.text.includes(
							`Rho: incomplete setup (claude not found (CLAUDE_BIN=${missing} does not exist))`,
						),
				),
			"the page's Rho line",
		);
		// claude fixed (a working Rho): the ticket that waited starts there.
		await rhoDown();
		await rhoUp();
		handIn(id, await started(id));
		settle();
	});

	test("only other-repo's Rho path is not a git repo: its tickets skip the Rho, fox's go; the tab shows 「Rho：other-repo 不可用（…）」 [FOX-6 AC10]", async () => {
		await novaDown();
		await rhoUp();
		await rename(
			join(dirs.other.rho, ".git"),
			join(dirs.other.rho, ".git-off"),
		);
		try {
			const why = `${dirs.other.rho} is not a git repo`;
			await waitFor(
				() => device.runner("rho")?.env?.repos?.["other-repo"] === why,
				"the self-check reports other-repo",
			);
			assert.equal(device.runner("rho")?.env?.claude, undefined);
			const f = mk("other-repo 等著", dirs.other.nova);
			await toReady(f);
			await sleep(5);
			const n = mk("fox 照派", dirs.fox.nova);
			await toReady(n);
			const sid = await started(n);
			assert.equal(must(n).ranOn, "rho");
			assert.equal(must(f).status, "ready");
			assert.ok(
				!mentions(rhoLog, f),
				"other-repo's ticket never reached the Rho",
			);
			await waitFor(
				async () =>
					(await rows()).some(
						(r) =>
							r.rho && r.text.includes(`Rho: other-repo unavailable (${why})`),
					),
				"the page's Rho line",
			);
			handIn(n, sid);
			await holds(() => must(f).status === "ready", "other-repo still waits");
			// Before the clone comes back, or the Rho would take it then.
			settle();
		} finally {
			await rename(
				join(dirs.other.rho, ".git-off"),
				join(dirs.other.rho, ".git"),
			);
		}
		await waitFor(
			() =>
				device.runner("rho")?.env &&
				!device.runner("rho")?.env?.repos?.["other-repo"],
			"other-repo usable again",
		);
		settle();
	});

	test("the 工單 tab shows NOVA and the Rho apart: online, 自動開工, 額度暫停 and environment problems [FOX-6 AC11]", async () => {
		await novaDown();
		await rhoDown();
		await waitFor(
			async () =>
				JSON.stringify((await rows()).map((r) => r.text)) ===
				JSON.stringify([
					"NOVA: offline · running 0/1",
					"Rho: offline · running 0/1",
				]),
			"both offline in the page",
		);
		// Both near their 5-hour limit (as rate_limit_events left it on disk).
		const novaReset = Date.now() + 2 * 3600_000;
		const rhoReset = Date.now() + 3 * 3600_000;
		const quota = (at: number) =>
			JSON.stringify({
				windows: {
					five_hour: { utilization: 0.95, resetsAt: at, status: "allowed" },
				},
				resumes: [],
			});
		await writeFile(join(novaPaths.stateDir, "quota.json"), quota(novaReset), {
			mode: 0o600,
		});
		await writeFile(join(rhoPaths.stateDir, "quota.json"), quota(rhoReset), {
			mode: 0o600,
		});
		await rename(
			join(dirs.other.rho, ".git"),
			join(dirs.other.rho, ".git-off"),
		);
		try {
			await novaUp();
			const ack = await device.command(
				"runner.autostart",
				{ on: false },
				undefined,
				"nova",
			);
			assert.equal(ack.ok, true, ack.error ?? "");
			await waitFor(
				() =>
					device.runner("nova")?.autoStart === false &&
					device.runner("nova")?.quota?.ok === false,
				"NOVA status",
			);
			await rhoUp();
			await waitFor(
				() =>
					device.runner("rho")?.quota?.ok === false &&
					device.runner("rho")?.env?.repos?.["other-repo"],
				"Rho status",
			);
			const both = await waitFor(async () => {
				const r = await rows();
				return (
					r.some((x) => !x.rho && x.text.includes("Quota paused")) &&
					r.some((x) => x.rho && x.text.includes("unavailable")) &&
					r
				);
			}, "NOVA and Rho lines in the page");
			const [n, p] = [both.find((r) => !r.rho), both.find((r) => r.rho)];
			assert.ok(n && p, JSON.stringify(both));
			assert.match(n.text, /^NOVA: online · auto-start paused/);
			// One account (FOX-56): both gates take the latest window, the Rho's.
			assert.ok(
				n.text.includes(`Quota paused, resets at ${resetText(rhoReset)}`),
				n.text,
			);
			assert.ok(!n.text.includes("Rho:"), n.text);
			assert.match(p.text, /^Rho: online · auto-start on/);
			assert.ok(
				p.text.includes(`Quota paused, resets at ${resetText(rhoReset)}`),
				p.text,
			);
			assert.ok(
				p.text.includes(
					`Rho: other-repo unavailable (${dirs.other.rho} is not a git repo)`,
				),
				p.text,
			);
			assert.ok(!p.text.includes("incomplete setup"), p.text);

			// The Rho without claude: its line says so; NOVA's line is unchanged.
			await rhoDown();
			await rhoUp({ claudeBin: join(tmp, "no", "claude") });
			await waitFor(() => device.runner("rho")?.env?.claude, "Rho env.claude");
			const after = await waitFor(async () => {
				const r = await rows();
				return (
					r
						.find((x) => x.rho)
						?.text.includes("Rho: incomplete setup (claude not found") && r
				);
			}, "the Rho line says 環境不完整");
			assert.match(
				after.find((r) => !r.rho)?.text ?? "",
				/^NOVA: online · auto-start paused/,
			);
		} finally {
			await rename(
				join(dirs.other.rho, ".git-off"),
				join(dirs.other.rho, ".git"),
			);
		}
		settle();
	});
});

/** The owner drags the Runner tab's rows: PUT /admin/api/runners/order. */
async function setOrder(order: RunnerId[]) {
	const res = await fetch(
		`${base.replace(/^ws:/, "http:")}/admin/api/runners/order`,
		{
			method: "PUT",
			headers: {
				...(await ownerHeaders()),
				"X-Fox": "1",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ order }),
		},
	);
	assert.equal(res.status, 200, await res.text());
	assert.deepEqual(runners.order(), order);
}

describe("the ticket scheduler follows the Runner tab's order (FOX-46)", () => {
	// Earlier tests leave NOVA paused, both quota gates shut and the Rho
	// without claude: start both afresh, taking work.
	before(async () => {
		await novaDown();
		await rhoDown();
		for (const p of [novaPaths, rhoPaths])
			await rm(join(p.stateDir, "quota.json"), { force: true });
		await novaUp();
		if (device.runner("nova")?.autoStart !== true) {
			const ack = await device.command(
				"runner.autostart",
				{ on: true },
				undefined,
				"nova",
			);
			assert.equal(ack.ok, true, ack.error ?? "");
		}
		await rhoUp();
		await waitFor(
			() =>
				device.runner("nova")?.autoStart === true &&
				device.runner("nova")?.quota?.ok !== false &&
				device.runner("rho")?.autoStart === true &&
				device.runner("rho")?.quota?.ok !== false &&
				!device.runner("rho")?.env?.claude,
			"both runners take work",
		);
	});
	afterEach(async () => {
		settle();
		await setOrder(["nova", "rho"]);
	});

	test("Rho → NOVA, both online and taking work, a repo with a Rho clone: the ticket starts on the Rho, NOVA gets nothing [FOX-46 AC1]", async () => {
		await novaUp();
		await rhoUp();
		await setOrder(["rho", "nova"]);
		const novas = await sessionsOf(novaPaths);
		const id = mk("Rho 排第一", dirs.fox.nova);
		await toReady(id);
		const sid = await started(id);
		assert.equal(must(id).ranOn, "rho");
		assert.equal(await sessionsOf(novaPaths), novas, "no claude on NOVA");
		assert.ok(!mentions(novaLog, id), "NOVA never heard of it");
		handIn(id, sid);
	});

	test("NOVA → Rho, NOVA offline, the Rho taking work: the ticket starts on the Rho [FOX-46 AC2]", async () => {
		await rhoUp();
		await novaDown();
		await setOrder(["nova", "rho"]);
		const id = mk("NOVA 不在", dirs.fox.nova);
		await toReady(id);
		const sid = await started(id);
		assert.equal(must(id).ranOn, "rho");
		handIn(id, sid);
	});

	test("ranOn=rho goes only to the Rho in either order: NOVA → Rho with both online → the Rho; the Rho offline → stays ready, NOVA gets nothing [FOX-46 AC3]", async () => {
		await novaUp();
		await rhoUp();
		await setOrder(["rho", "nova"]);
		const id = mk("跑過 Rho", dirs.fox.nova);
		await toReady(id);
		const first = await started(id);
		assert.equal(must(id).ranOn, "rho");
		handIn(id, first);

		await setOrder(["nova", "rho"]);
		const novas = await sessionsOf(novaPaths);
		await toReady(id); // 退回重做
		const again = await started(id);
		assert.equal(again, first, "the same Rho session goes on");
		assert.equal(await sessionsOf(novaPaths), novas);
		handIn(id, again);

		for (const order of [
			["nova", "rho"],
			["rho", "nova"],
		] as RunnerId[][]) {
			await rhoDown();
			await setOrder(order);
			await toReady(id);
			await holds(() => must(id).status === "ready", "waits for the Rho", 800);
			assert.equal(await sessionsOf(novaPaths), novas, "NOVA gets no start");
			await rhoUp();
			handIn(id, await started(id));
		}
	});

	test("the first online runner in the order has auto-start paused: the next one takes the ticket (FOX-178) [FOX-46 AC4]", async () => {
		await novaUp();
		await rhoUp();
		await setOrder(["nova", "rho"]);
		const off = await device.command(
			"runner.autostart",
			{ on: false },
			undefined,
			"nova",
		);
		assert.equal(off.ok, true);
		await waitFor(
			() => device.runner("nova")?.autoStart === false,
			"NOVA paused",
		);
		try {
			const id = mk("NOVA 暫停", dirs.fox.nova);
			await toReady(id);
			handIn(id, await started(id));
			assert.equal(must(id).ranOn, "rho");
		} finally {
			await device.command("runner.autostart", { on: true }, undefined, "nova");
			await waitFor(
				() => device.runner("nova")?.autoStart === true,
				"NOVA on again",
			);
		}
	});

	test("a ticket that ran on NOVA comes back to ready with the order Rho → NOVA: it goes on in NOVA's session, the Rho gets nothing; with NOVA offline it waits for NOVA (#46 D3)", async () => {
		await novaUp();
		await rhoUp();
		const id = mk("NOVA 上做過", dirs.fox.nova);
		await toReady(id);
		const first = await started(id);
		assert.equal(must(id).ranOn, "nova");
		handIn(id, first);
		await setOrder(["rho", "nova"]);
		const rhos = await sessionsOf(rhoPaths);
		await toReady(id); // 退回重做
		assert.equal(await started(id), first, "the same NOVA session");
		assert.equal(must(id).ranOn, "nova");
		assert.equal(await sessionsOf(rhoPaths), rhos, "no claude on the Rho");
		handIn(id, first);

		await novaDown();
		await toReady(id);
		await holds(() => must(id).status === "ready", "waits for NOVA", 800);
		assert.equal(await sessionsOf(rhoPaths), rhos, "the Rho gets no start");
		await novaUp();
		assert.equal(await started(id), first, "NOVA back: the same session");
		handIn(id, first);
	});

	test("Rho → NOVA, both online: a repo with no Rho clone, or one the Rho's self-check skips, goes to NOVA [FOX-46 AC5]", async () => {
		await novaUp();
		await rhoUp();
		await setOrder(["rho", "nova"]);
		const rhos = await sessionsOf(rhoPaths);
		const a = mk("Rho 沒有 clone", dirs.nopi.nova);
		await toReady(a);
		const sa = await started(a);
		assert.equal(must(a).ranOn, "nova");
		handIn(a, sa);

		await rename(
			join(dirs.other.rho, ".git"),
			join(dirs.other.rho, ".git-off"),
		);
		try {
			await waitFor(
				() => device.runner("rho")?.env?.repos?.["other-repo"],
				"the self-check skips other-repo",
			);
			const b = mk("Rho clone 壞了", dirs.other.nova);
			await toReady(b);
			const sb = await started(b);
			assert.equal(must(b).ranOn, "nova");
			handIn(b, sb);
		} finally {
			await rename(
				join(dirs.other.rho, ".git-off"),
				join(dirs.other.rho, ".git"),
			);
		}
		assert.equal(await sessionsOf(rhoPaths), rhos, "no claude on the Rho");
		await waitFor(
			() =>
				device.runner("rho")?.env &&
				!device.runner("rho")?.env?.repos?.["other-repo"],
			"other-repo usable again",
		);
	});
});
