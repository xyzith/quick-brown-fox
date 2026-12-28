/**
 * FOX-59 end to end: NOVA and the Rho runner work alike (commands, sessions,
 * auto-start, pairing, self-check, the order). Each test starts its own hub
 * (a hub.db file, a clock the test may move) with a NOVA and a Rho runner,
 * each with its own home dir; the repo list is one entry, a name and a
 * path relative to home, so each runner finds its clone (with fox-sync) at
 * <its home>/work/fox. The browser parts run in headless Chromium.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_RUNNER_LIMIT,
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
import { DeviceClient } from "../src/devtools/device.ts";
import { pair } from "../src/pair-cli.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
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
import { startHub } from "./fixtures/hub.ts";
import {
	button,
	openTicket,
	reloadTickets,
	runnerRows,
	ticketDetail,
	ticketList,
} from "./fixtures/tickets-ui.ts";
import { git, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const MIN = 60_000;
const REL = "work/fox";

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
/** The canonical copy every clone's fox-sync points at. */
let up: string;
const repos: Repo[] = [{ name: "fox", path: REL }];
let deviceKey: SigningKey;
let web: Awaited<ReturnType<typeof webDirs>>;

interface World {
	dir: string;
	http: string;
	relay: Relay;
	tickets: TicketStore;
	runners: RunnerStore;
	paths: Record<RunnerId, RunnerPaths>;
	homes: Record<RunnerId, string>;
	live: Partial<Record<RunnerId, Runner>>;
	device?: DeviceClient;
	close(): Promise<void>;
}
let world: World | undefined;
let n = 0;

const devicesJson = (keys: SigningKey[]) =>
	JSON.stringify(
		keys.map((k) => ({ kid: k.kid, pub: k.pub, name: "phone", pairedAt: "x" })),
	);

/**
 * Starts a hub on `<dir>/hub.db` whose clock is hubNow. `rhoDevices: false`
 * leaves the Rho with no paired device (AC10).
 */
async function freshWorld(
	o: {
		rhoDevices?: boolean;
		order?: RunnerId[];
		graceMs?: number;
		seed?: (db: string) => Promise<void>;
	} = {},
): Promise<World> {
	const dir = join(tmp, `w${++n}`);
	const paths = {
		nova: { configDir: join(dir, "nova-config"), stateDir: join(dir, "nova") },
		rho: { configDir: join(dir, "rho-config"), stateDir: join(dir, "rho") },
	};
	const homes = { nova: join(dir, "nova-home"), rho: join(dir, "rho-home") };
	const runners = new RunnerStore(join(dir, "hub.db"));
	for (const role of ["nova", "rho"] as const) {
		const p = paths[role];
		await mkdir(p.configDir, { recursive: true, mode: 0o700 });
		await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
		if (role === "nova" || o.rhoDevices !== false)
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
		// Each home has its own clone at the same relative place.
		const clone = join(homes[role], REL);
		await mkdir(join(homes[role], "work"), { recursive: true });
		execFileSync("git", ["clone", "-q", "-o", "fox-sync", up, clone]);
		git(clone, "config", "user.email", "t@example.invalid");
		git(clone, "config", "user.name", "t");
	}
	if (o.order) runners.setOrder(o.order);
	await o.seed?.(join(dir, "hub.db"));
	const tickets = new TicketStore(join(dir, "hub.db"), undefined, repos);
	const hub = await startHub({
		web,
		tickets,
		runners,
		repos,
		scheduleMs: 100,
		now: hubNow,
		...(o.graceMs !== undefined && { offlineGraceMs: o.graceMs }),
	});
	const { server, made } = hub;
	const http = hub.http;
	const w: World = {
		dir,
		http,
		relay: hub.relay,
		tickets,
		runners,
		paths,
		homes,
		live: {},
		close: async () => {
			w.device?.close();
			for (const r of Object.values(w.live)) await r?.stop();
			w.live = {};
			made.close();
			server.close();
		},
	};
	world = w;
	return w;
}

function makeRunner(
	w: World,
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
			if (process.env.FOX_E2E_LOG) console.error(`[${role}] ${m}`);
		},
		selfCheckIntervalMs: 150,
		...o,
	});
}

/** Starts that runner and waits until it holds its slot and reported. */
async function upRunner(
	w: World,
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

async function down(w: World, role: RunnerId) {
	await w.live[role]?.stop();
	delete w.live[role];
	await waitFor(() => !w.relay.runnerState(role).online, `${role} offline`);
}

async function deviceOf(w: World, key = deviceKey) {
	// Paired with NOVA: its key pinned, as after the page's pairing.
	const d = await DeviceClient.connect(
		`${w.http.replace(/^http:/, "ws:")}/admin/ws`,
		await ownerHeaders(),
		key,
		[
			{
				id: "nova",
				pub: (await loadOrCreateRunnerKey(w.paths.nova.configDir)).pub,
			},
		],
	);
	if (key === deviceKey) w.device = d;
	return d;
}

/** A ready ticket on the listed repo (by name), approved by the device. */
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
	w.tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await signAuthorization(deviceKey, w.tickets.get(id) as Ticket),
	);
	return id;
}

const stillReady = (w: World, id: number) => {
	const t = w.tickets.get(id) as Ticket;
	return t.status === "ready" && t.ranOn === undefined;
};
const sessionsOn = async (w: World, role: RunnerId) =>
	(await readdir(join(w.paths[role].stateDir, "sessions")).catch(() => []))
		.length;
const runsOn = (w: World, id: number, role: RunnerId) =>
	waitFor(() => {
		const t = w.tickets.get(id) as Ticket;
		return t.status === "running" && t.ranOn === role && t;
	}, `ticket ${id} running on ${role}`);

/** The first line fake claude writes: its cwd and argv. */
async function initOf(w: World, role: RunnerId, sid: string) {
	return waitFor(async () => {
		const out = await readFile(
			join(w.paths[role].stateDir, "sessions", sid, "out.jsonl"),
			"utf8",
		).catch(() => "");
		if (!out) return undefined;
		return JSON.parse(out.split("\n")[0]) as { cwd: string; argv: string[] };
	}, `init line of ${sid}`);
}

/** Text of the session's out.jsonl. */
const outOf = (w: World, role: RunnerId, sid: string) =>
	readFile(
		join(w.paths[role].stateDir, "sessions", sid, "out.jsonl"),
		"utf8",
	).catch(() => "");

/** A page on the world's hub, paired with its NOVA runner. */
async function novaPage(w: World): Promise<Page> {
	const a = await openAdmin(w.http, ownerHeaders);
	await pairInPage(a.page, controlSocket(w.paths.nova), "Playwright", "nova");
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	return a.page;
}
/** The page pairs with the Rho too, from the Runner tab (FOX-59). */
async function pairRho(page: Page, w: World) {
	await tab(page, "Runners");
	const rhoRow = page.locator(
		'fox-runners article.runner-card[data-runner="rho"]',
	);
	// In the Details dialog (FOX-165); Pair closes it.
	await button(await runnerDetails(rhoRow), "Pair with this browser").click();
	await pairInPage(page, controlSocket(w.paths.rho), "Playwright Rho");
}
const tab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true }).click();
async function rows(page: Page) {
	await reloadTickets(page);
	return runnerRows(page);
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-uniform-"));
	up = join(tmp, "up");
	await mkdir(up, { recursive: true });
	git(up, "init", "-q", "-b", "main");
	git(up, "config", "user.email", "t@example.invalid");
	git(up, "config", "user.name", "t");
	await writeFile(join(up, "a.txt"), "a\n");
	git(up, "add", ".");
	git(up, "commit", "-qm", "init");
	// A push target: no checked-out branch to refuse it.
	git(up, "config", "receive.denyCurrentBranch", "ignore");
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

describe("every runner works alike (FOX-59)", () => {
	test("the Rho, idle past the probe interval with no rate_limit_event, runs one quota probe and reports its quota; the header shows its use [FOX-59 AC1]", async () => {
		const w = await freshWorld({ order: ["rho", "nova"] });
		await writeFile(
			join(w.paths.rho.stateDir, ".fake-probe"),
			"RATE 0.4 0.5 7200 86400",
		);
		await upRunner(w, "nova");
		await upRunner(w, "rho", {
			quotaProbeIdleMs: 1000,
			quotaProbeTimeoutMs: 5000,
		});
		const log = await waitFor(
			async () =>
				(
					await readFile(
						join(w.paths.rho.stateDir, ".fake-probe-log"),
						"utf8",
					).catch(() => "")
				).trim(),
			"a probe on the Rho",
		);
		assert.equal(log.split("\n").length, 1, "one probe");
		assert.ok(log.includes("--no-session-persistence"));
		await waitFor(
			() =>
				w.relay.runnerState("rho").quota?.windows?.five_hour?.utilization ===
				0.4,
			"the Rho's quota at the hub",
		);
		const d = await deviceOf(w);
		await waitFor(
			() => d.runner("rho")?.quota?.windows?.five_hour?.utilization === 0.4,
			"the Rho's windows in the runner frame",
		);
		const page = await novaPage(w);
		// The Rho is first in the order, so the header names its agent (FOX-230).
		const status = page.locator("fox-runner-status");
		await waitFor(
			async () => /Rho claude 5h 40%/.test((await status.textContent()) ?? ""),
			"the header shows the Rho's agent at 5h 40%",
		);
	});

	test("the owner pauses the Rho's auto-start from the page: the Rho takes it, the page says 暫停, no ticket goes to the Rho; still paused after a Rho restart; on again, the ticket starts there [FOX-59 AC2]", async () => {
		const w = await freshWorld({ graceMs: 0 });
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		await waitFor(() => d.runner("rho")?.online, "the device sees the Rho");
		const ack = await d.command(
			"runner.autostart",
			{ on: false },
			undefined,
			"rho",
		);
		assert.equal(ack.ok, true, ack.error ?? "");
		await waitFor(
			() => w.relay.runnerState("rho").autoStart === false,
			"the hub sees the Rho paused",
		);
		const id = await readyTicket(w, "暫停中不接");
		await holds(() => stillReady(w, id), "nothing goes to a paused Rho");
		await down(w, "rho");
		await upRunner(w, "rho");
		assert.equal(w.relay.runnerState("rho").autoStart, false, "kept");
		await holds(() => stillReady(w, id), "still paused after a restart");
		await upRunner(w, "nova", { claude: { bin: "/nonexistent/claude" } });
		const page = await novaPage(w);
		await pairRho(page, w);
		await reloadTickets(page);
		const rhoLine = ticketList(page).locator(
			"div.autostart[data-runner='rho']",
		);
		await waitFor(
			async () =>
				/Rho: online · auto-start paused/.test(
					(await rhoLine.textContent()) ?? "",
				),
			"the Rho line says 暫停",
		);
		// Switched on the Rho's card since FOX-105.
		await tab(page, "Runners");
		await button(
			page.locator('fox-runners article.runner-card[data-runner="rho"]'),
			"Resume auto-start",
		).click();
		await runsOn(w, id, "rho");
	});

	test("NOVA's claude cannot run: its status carries the env problem, the page shows it, and the scheduler gives NOVA nothing [FOX-59 AC3]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova", { claude: { bin: "/nonexistent/claude" } });
		await waitFor(
			() => w.relay.runnerState("nova").env?.claude,
			"NOVA's env problem at the hub",
		);
		assert.match(
			w.relay.runnerState("nova").env?.claude ?? "",
			/claude not found/,
		);
		const id = await readyTicket(w, "NOVA 環境不完整");
		await holds(() => stillReady(w, id), "NOVA gets nothing");
		assert.equal(await sessionsOn(w, "nova"), 0);
		const d = await deviceOf(w);
		await waitFor(
			() => d.runner("nova")?.env?.claude,
			"the device sees NOVA's env",
		);
		// Pairing needs no claude.
		const page = await novaPage(w);
		const r = await rows(page);
		assert.match(
			r.find((x) => !x.rho)?.text ?? "",
			/NOVA: incomplete setup \(claude not found/,
		);
	});

	test("the owner picks the Rho for a plain session: it runs in the Rho's clone, takes a message, an interrupt and a close [FOX-59 AC4]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		await waitFor(
			() => d.runner("rho")?.online && d.isOnline("nova"),
			"both online",
		);
		const page = await novaPage(w);
		await pairRho(page, w);
		await tab(page, "Chat");
		await page.getByRole("button", { name: "+ New chat" }).click();
		const form = page.locator("section.pane.new");
		await form.getByLabel("Runner").selectOption("rho");
		await form.locator("textarea").fill("hello rho");
		await page
			.getByRole("button", { name: "Start plain chat", exact: true })
			.click();
		const sid = await waitFor(async () => {
			const s = await readdir(join(w.paths.rho.stateDir, "sessions")).catch(
				() => [],
			);
			return s[0];
		}, "a session on the Rho");
		assert.equal(await sessionsOn(w, "nova"), 0, "nothing on NOVA");
		const init = await initOf(w, "rho", sid);
		assert.equal(init.cwd, join(w.homes.rho, REL));
		await waitFor(
			async () => (await outOf(w, "rho", sid)).includes("hello rho"),
			"first turn",
		);
		// The device learns the session is the Rho's from the Rho's list.
		await d.request("session.list", {}, "rho");
		assert.equal(d.runnerOf(sid), "rho");
		await d.request("session.send", { sessionId: sid, text: "SLEEP 3000" });
		await sleep(300);
		await d.request("session.interrupt", { sessionId: sid });
		await d.request("session.send", { sessionId: sid, text: "second" });
		await waitFor(
			async () => (await outOf(w, "rho", sid)).includes("second"),
			"second turn",
		);
		await waitFor(async () => {
			const a = await d.command("session.close", { sessionId: sid });
			return a.ok;
		}, "closed");
	});

	test("the owner picks the Rho for a worktree session: the worktree is made from the Rho's clone and the session talks [FOX-59 AC5]", async () => {
		const w = await freshWorld();
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		await waitFor(() => d.runner("rho")?.online, "Rho online");
		const { sessionId } = await d.request<
			{ sessionId: string },
			"session.create"
		>(
			"session.create",
			{ cwd: REL, prompt: "wt hello", worktree: {}, runner: "rho" },
			"rho",
		);
		const init = await initOf(w, "rho", sessionId);
		assert.ok(
			init.cwd.startsWith(join(w.paths.rho.stateDir, "worktrees")),
			init.cwd,
		);
		assert.equal(
			git(init.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
			join(w.homes.rho, REL, ".git"),
		);
		await d.request("session.send", { sessionId, text: "wt second" });
		await waitFor(
			async () => (await outOf(w, "rho", sessionId)).includes("wt second"),
			"second turn",
		);
	});

	test("the owner picks the Rho for a manager session: it is made on the Rho over the Rho's clone and talks [FOX-59 AC6]", async () => {
		const w = await freshWorld();
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		await waitFor(() => d.runner("rho")?.online, "Rho online");
		const { sessionId } = await d.request<
			{ sessionId: string },
			"session.create"
		>(
			"session.create",
			{ cwd: REL, prompt: "mgr hello", manager: true, runner: "rho" },
			"rho",
		);
		const init = await initOf(w, "rho", sessionId);
		assert.ok(init.cwd.startsWith(join(w.paths.rho.stateDir, "managers")));
		const i = init.argv.indexOf("--add-dir");
		assert.equal(init.argv[i + 1], join(w.homes.rho, REL));
		await d.request("session.send", { sessionId, text: "mgr second" });
		await waitFor(
			async () => (await outOf(w, "rho", sessionId)).includes("mgr second"),
			"second turn",
		);
	});

	test("a ready ticket without ranOn, the owner starts it on the Rho from the page: it runs there, ranOn rho [FOX-59 AC7]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		await waitFor(
			() => d.runner("rho")?.online && d.isOnline("nova"),
			"both online",
		);
		for (const r of ["nova", "rho"] as const)
			assert.equal(
				(await d.command("runner.autostart", { on: false }, undefined, r)).ok,
				true,
			);
		const id = await readyTicket(w, "指定在 Rho 開工");
		await holds(() => stillReady(w, id), "paused: nothing starts by itself");
		const page = await novaPage(w);
		await pairRho(page, w);
		await openTicket(page, id);
		await ticketDetail(page).getByLabel("Start on").selectOption("rho");
		await button(ticketDetail(page), "Start").click();
		const t = await runsOn(w, id, "rho");
		const init = await initOf(w, "rho", t.sessions.at(-1) as string);
		assert.equal(
			git(init.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
			join(w.homes.rho, REL, ".git"),
		);
		assert.equal(await sessionsOn(w, "nova"), 0);
	});

	test("order Rho → NOVA, both online: a new session request naming no runner opens on the Rho [FOX-59 AC8]", async () => {
		const w = await freshWorld({ order: ["rho", "nova"] });
		await upRunner(w, "nova");
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		await waitFor(
			() => d.runner("rho")?.online && d.isOnline("nova"),
			"both online",
		);
		// As an older page sends it: no runner in the body, no target.
		const a = await d.command(
			"session.create",
			{ cwd: REL, prompt: "who takes me" },
			undefined,
			"auto",
		);
		assert.equal(a.ok, true, a.error ?? "");
		const sid = (a.result as { sessionId: string }).sessionId;
		await initOf(w, "rho", sid);
		assert.equal(await sessionsOn(w, "nova"), 0);
		// The hub's pick for the page is the Rho too.
		assert.equal(d.pick, "rho");
	});

	test("a pending runner named with no 「rho」 that runs as role rho shows as Rho in the Runner tab [FOX-59 AC9]", async () => {
		// FOX-106: no roles any more; a pending runner shows with its name
		// hint, which the approval form is prefilled with.
		const w = await freshWorld();
		const stranger = {
			configDir: join(w.dir, "spare-config"),
			stateDir: join(w.dir, "spare"),
		};
		await mkdir(stranger.configDir, { recursive: true, mode: 0o700 });
		await mkdir(stranger.stateDir, { recursive: true, mode: 0o700 });
		const r = makeRunner(w, "rho", { paths: stranger, name: "box-two" });
		await r.start();
		try {
			const pending = await waitFor(async () => {
				const j = (await adminGet(w, "/admin/api/runners")) as {
					pending: { name?: string; role?: string }[];
				};
				return j.pending.find((p) => p.name === "box-two");
			}, "box-two pending");
			assert.equal(pending.role, undefined);
			const a = await openAdmin(w.http, ownerHeaders);
			const row = a.page
				.locator("fox-runners li")
				.filter({ hasText: "box-two" });
			await row.waitFor();
			assert.equal(
				await row.locator("input[name=name]").inputValue(),
				"box-two",
			);
			assert.equal(await row.locator("select").count(), 0, "no role");
		} finally {
			await r.stop();
		}
	});

	test("an unpaired browser pairs with the Rho the way it pairs with NOVA, then its commands reach the Rho; a command an unpaired key signs is still refused by the Rho [FOX-59 AC10]", async () => {
		const w = await freshWorld({ rhoDevices: false });
		await upRunner(w, "nova");
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		await waitFor(() => d.runner("rho")?.online, "Rho online");
		const refused = await d.command(
			"runner.autostart",
			{ on: false },
			undefined,
			"rho",
		);
		assert.equal(refused.ok, false, "the Rho does not know this key");
		// The DeviceConn flow, as NOVA's.
		const said: string[] = [];
		let shown!: (c: string) => void;
		const code = new Promise<string>((r) => {
			shown = r;
		});
		const cli = pair(controlSocket(w.paths.rho), {
			ask: () => code,
			say: (l) => said.push(l),
		});
		await waitFor(
			() => said.some((l) => l.startsWith("Runner")),
			"the Rho's pairing window",
		);
		const p = await d.pair("phone", "rho");
		shown(p.code);
		assert.equal(await cli, true, said.join(" / "));
		assert.equal(await p.done, d.runner("rho")?.runnerPub);
		const ok = await d.command(
			"runner.autostart",
			{ on: false },
			undefined,
			"rho",
		);
		assert.equal(ok.ok, true, ok.error ?? "");
		const stranger = await deviceOf(w, await generateSigningKey());
		await waitFor(
			() => stranger.runner("rho")?.online,
			"stranger sees the Rho",
		);
		const no = await stranger.command(
			"runner.autostart",
			{ on: true },
			undefined,
			"rho",
		);
		assert.equal(no.ok, false, "an unpaired key is refused");
		stranger.close();
		// The page: paired with NOVA only; pairs with the Rho in the Runner tab.
		const page = await novaPage(w);
		await pairRho(page, w);
		// Switched on the Rho's card since FOX-105.
		await button(
			page.locator('fox-runners article.runner-card[data-runner="rho"]'),
			"Resume auto-start",
		).click();
		await reloadTickets(page);
		const rhoLine = ticketList(page).locator(
			"div.autostart[data-runner='rho']",
		);
		await waitFor(
			async () => /auto-start on/.test((await rhoLine.textContent()) ?? ""),
			"the Rho took the page's command",
		);
	});

	test("order Rho → NOVA, the Rho offline under its grace, NOVA online: NOVA takes nothing and its line says 待命; once the grace is over NOVA takes it [FOX-59 AC11]", async () => {
		const w = await freshWorld({ order: ["rho", "nova"] });
		await upRunner(w, "rho");
		await upRunner(w, "nova");
		await down(w, "rho");
		const id = await readyTicket(w, "等 Rho 回來");
		await holds(() => stillReady(w, id), "NOVA waits out the Rho's grace");
		const d = await deviceOf(w);
		await waitFor(
			() => d.runner("nova")?.standby?.for === "rho",
			"NOVA's standby",
		);
		const page = await novaPage(w);
		const r = await rows(page);
		assert.match(
			r.find((x) => !x.rho)?.text ?? "",
			/NOVA: standby \(Rho offline \d+m, takes over at 30m\)/,
		);
		skew = OFFLINE_GRACE_MS + MIN;
		await runsOn(w, id, "nova");
	});

	test("one repo list entry (name + path under home), two homes: tickets on NOVA and on the Rho open their worktrees at the same place under each home [FOX-59 AC12]", async () => {
		const w = await freshWorld({ graceMs: 0 });
		await upRunner(w, "nova");
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		await waitFor(
			() => d.runner("rho")?.online && d.isOnline("nova"),
			"both online",
		);
		for (const r of ["nova", "rho"] as const)
			await d.command("runner.autostart", { on: false }, undefined, r);
		const a = await readyTicket(w, "在 NOVA");
		const b = await readyTicket(w, "在 Rho");
		for (const [id, r] of [
			[a, "nova"],
			[b, "rho"],
		] as const) {
			const ack = await d.command(
				"session.create",
				{ cwd: REL, prompt: "Start.", ticket: id },
				undefined,
				r,
			);
			assert.equal(ack.ok, true, ack.error ?? "");
			const t = await runsOn(w, id, r);
			const init = await initOf(w, r, t.sessions.at(-1) as string);
			assert.equal(
				git(
					init.cwd,
					"rev-parse",
					"--path-format=absolute",
					"--git-common-dir",
				),
				join(w.homes[r], REL, ".git"),
			);
		}
	});

	test("an old ticket whose repo is NOVA's absolute path, approved before the upgrade: the upgraded hub shows its name, and it still starts and is accepted [FOX-59 AC12]", async () => {
		let oid = 0;
		const w = await freshWorld({
			seed: async (db) => {
				// A draft made now, then rewritten as the hub stored it before
				// this ticket: NOVA's absolute path, approved over that.
				const old = new TicketStore(db, undefined, repos);
				oid = old.create(
					{ title: "舊工單", repo: "fox", story: "s", acceptance: ["a"] },
					"user",
				).id;
				const doc = {
					...(old.get(oid) as Ticket),
					repo: join("/srv/old-home", REL),
				};
				old.close();
				const grant = await signAuthorization(deviceKey, doc);
				const raw = new DatabaseSync(db);
				raw.prepare("UPDATE tickets SET doc = ? WHERE id = ?").run(
					JSON.stringify({
						...doc,
						status: "ready",
						authorization: grant,
						approvedAt: new Date().toISOString(),
					}),
					oid,
				);
				raw.close();
			},
		});
		const t0 = w.tickets.get(oid) as Ticket;
		assert.equal(t0.repo, "fox");
		assert.equal(t0.status, "ready");
		await upRunner(w, "nova");
		const t = await runsOn(w, oid, "nova");
		const sid = t.sessions.at(-1) as string;
		const init = await initOf(w, "nova", sid);
		const wt = init.cwd;
		assert.equal(
			git(wt, "rev-parse", "--path-format=absolute", "--git-common-dir"),
			join(w.homes.nova, REL, ".git"),
		);
		// What the session's hand-in does: commit, push to fox-sync.
		const branch = git(wt, "rev-parse", "--abbrev-ref", "HEAD");
		await writeFile(join(wt, "old.txt"), "old\n");
		git(wt, "add", "old.txt");
		git(wt, "commit", "-qm", "old ticket");
		const head = git(wt, "rev-parse", "HEAD");
		git(wt, "push", "-q", "fox-sync", `+${branch}:${branch}`);
		w.tickets.sessionOp(oid, sid, "status", { status: "review", branch, head });
		const d = await deviceOf(w);
		await waitFor(() => d.isOnline("nova"), "NOVA online");
		const acc = await d.accept(w.tickets.get(oid) as Ticket);
		assert.ok(acc);
		await waitFor(
			() => (w.tickets.get(oid) as Ticket).status === "done",
			"accepted",
		);
		assert.match(
			git(join(w.homes.nova, REL), "log", "-1", "--format=%B"),
			new RegExp(`Fox-Head: ${head}`),
		);
	});

	test("a runner with no limit stored gets the code's default, 1 for every runner; a stored one is left as is [FOX-59 AC13]", async () => {
		assert.equal(DEFAULT_RUNNER_LIMIT, 1);
		const db = join(tmp, "limits.db");
		const nova = await generateSigningKey();
		const rho = await generateSigningKey();
		new TicketStore(db).close();
		const s = new RunnerStore(db);
		s.add(nova.pub, "NOVA", "nova");
		s.add(rho.pub, "Rho", "rho");
		assert.deepEqual(s.limits(), { nova: 1, rho: 1 });
		s.setLimits({ nova: 2, rho: 2 });
		assert.deepEqual(new RunnerStore(db).limits(), { nova: 2, rho: 2 });
		// A runner approved since: the default.
		const lab = await generateSigningKey();
		const rec = s.add(lab.pub, "Lab");
		assert.equal(s.limits()[rec.id], 1);
	});
});

async function adminGet(w: World, path: string): Promise<unknown> {
	const res = await fetch(`${w.http}${path}`, {
		headers: await ownerHeaders(),
	});
	return res.json();
}
