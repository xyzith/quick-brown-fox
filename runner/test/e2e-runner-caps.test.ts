/**
 * FOX-121 end to end: what each runner takes, set in the Runner tab
 * (its agent's Tickets and Chat in the ability matrix, FOX-224) and kept in hub.db next to the
 * order and the limits. A runner without Tickets is passed over by the
 * scheduler for a ticket that ran nowhere (a ticket that ran on it still
 * waits for it); a runner without Chat gets no new chat (the New chat
 * Runner select leaves it out, Auto skips it, the hub refuses one sent to
 * it). Every capability is on by default, also on a hub.db from before.
 *
 * The NOVA and Rho world (runner ids `nova` and `rho`, decision D1) is
 * fixtures/finish-world.ts; the upgrade test writes its hub.db by hand and
 * opens it the way the hub does (stores, then the hub migrations).
 */

import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { generateSigningKey, type Repo, type RunnerId } from "@fox/shared";
import type { Page } from "playwright";
import { migrateHub } from "../../hub/src/migrate.ts";
import { HUB_MIGRATIONS } from "../../hub/src/migrations.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { controlSocket } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { matrixBox, matrixOpen } from "./fixtures/ability-matrix.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import {
	type AdminPage,
	buildWeb,
	closeBrowser,
	openAdmin,
	pairInPage,
	webDirs,
} from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishDevice,
	finishHubReboot,
	finishReady,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { connectDevice, startHub } from "./fixtures/hub.ts";
import { ranOnReady, runningOn, sessionDirs } from "./fixtures/reassign.ts";
import { button } from "./fixtures/tickets-ui.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

/** A runner's capabilities (FOX-121). */
interface Caps {
	tickets: boolean;
	chat: boolean;
	/** FOX-122. */
	"test-unit": boolean;
	"test-e2e": boolean;
}
/** What FOX-121 adds to RunnerStore. */
type CapsStore = RunnerStore & {
	caps(): Record<RunnerId, Caps>;
	setCaps(id: RunnerId, caps: Partial<Caps>): Caps;
};
interface Listed {
	paired: { id: string; name: string; online: boolean }[];
	caps?: Record<string, Caps>;
}

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const ALL_ON: Caps = {
	tickets: true,
	chat: true,
	"test-unit": true,
	"test-e2e": true,
};

let pages: AdminPage[] = [];
let stopUpgrade: (() => Promise<void>) | undefined;

/** An owner call to /admin/api on `http` (write calls carry X-Fox). */
async function adminApi<T = unknown>(
	http: string,
	method: string,
	path: string,
	body?: unknown,
): Promise<{ status: number; json: T & { error?: string } }> {
	const res = await fetch(`${http}/admin/api${path}`, {
		method,
		headers: {
			...(await ownerHeaders()),
			...(method !== "GET" && {
				"X-Fox": "1",
				"Content-Type": "application/json",
			}),
		},
		...(body !== undefined && { body: JSON.stringify(body) }),
	});
	const text = await res.text();
	let json: T & { error?: string };
	try {
		json = JSON.parse(text);
	} catch {
		json = { error: text } as T & { error?: string };
	}
	return { status: res.status, json };
}

/** The owner sets runner `id`'s capabilities through the admin API. */
async function setCapsApi(w: FinishWorld, id: RunnerId, caps: Partial<Caps>) {
	const r = await adminApi<{ caps: Caps }>(
		w.http,
		"PUT",
		`/runners/${id}/caps`,
		{ caps },
	);
	assert.equal(
		r.status,
		200,
		`PUT /admin/api/runners/${id}/caps: ${r.json.error ?? JSON.stringify(r.json)}`,
	);
	return r.json.caps;
}

/** `f` stays true for `ms` (the scheduler ticks every 100ms). */
async function keeps(
	f: () => boolean | Promise<boolean>,
	what: string,
	ms = 1500,
) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(20))
		assert.ok(await f(), what);
}

const toTab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true }).click();
/** FOX-224: the boxes are in the ability matrix, on the row of the runner's agent `claude`. */
const capBox = (page: Page, id: string, cap: keyof typeof COLUMN) =>
	matrixBox(page, `${id}/claude`, COLUMN[cap]);
const COLUMN = {
	tickets: "Tickets",
	chat: "Chat",
	"test-unit": "Unit tests",
	"test-e2e": "E2E tests",
} as const;
const chatTab = (page: Page) => page.locator("fox-app main > fox-chat");

/** A page on `http` paired with the runner whose control socket is `socket` (id `nova`). */
async function novaPage(http: string, socket: string) {
	const a = await openAdmin(http, ownerHeaders);
	pages.push(a);
	await pairInPage(a.page, socket, "Playwright", "nova");
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	return a;
}

/** What the matrix shows for each of `ids`, as `{id: {tickets, chat, …}}`. */
async function boxesOn(page: Page, ids: string[]) {
	await matrixOpen(page);
	const out: Record<string, Caps> = {};
	for (const id of ids) {
		const on = async (cap: keyof typeof COLUMN) =>
			(await capBox(page, id, cap)).isChecked();
		out[id] = {
			tickets: await on("tickets"),
			chat: await on("chat"),
			"test-unit": await on("test-unit"),
			"test-e2e": await on("test-e2e"),
		};
	}
	return out;
}

before(() => finishSetup("fox-e2e-runner-caps-", { web: true }));
afterEach(async () => {
	for (const a of pages) await a.context.close().catch(() => {});
	pages = [];
	await stopUpgrade?.();
	stopUpgrade = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

describe("each runner's capabilities: tickets and chat (FOX-121)", () => {
	test("Rho's Tickets off, NOVA full: a ready ticket without ranOn is not started on the Rho, waits for NOVA and starts there once NOVA has room [FOX-121 AC1]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		w.relay.setLimits({ nova: 1, rho: 1 });
		assert.deepEqual(await setCapsApi(w, "rho", { tickets: false }), {
			...ALL_ON,
			tickets: false,
		});
		await finishRunner(w, "nova");
		await finishRunner(w, "rho");
		const first = await finishReady(w, "NOVA 滿載");
		await runningOn(w, first, "nova");
		const second = await finishReady(w, "等 NOVA");
		await keeps(() => {
			const t = finishTicket(w, second);
			return t.status === "ready" && t.ranOn === undefined;
		}, "the second ticket waits (not started on the Rho)");
		assert.deepEqual(await sessionDirs(w, "rho"), [], "nothing ran on the Rho");
		// NOVA gets room: the waiting ticket goes there.
		w.relay.setLimits({ nova: 2, rho: 1 });
		await runningOn(w, second, "nova");
		assert.deepEqual(
			await sessionDirs(w, "rho"),
			[],
			"still nothing on the Rho",
		);
	});

	test("Rho's Tickets off, a ready ticket that ran on the Rho: it waits for the Rho while NOVA is idle (not handed to NOVA), and starts on the Rho once it is back [FOX-121 AC2]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		w.relay.setLimits({ nova: 1, rho: 1 });
		await setCapsApi(w, "rho", { tickets: false });
		await finishRunner(w, "nova");
		const d = await finishDevice(w);
		const { id } = await ranOnReady(w, d.key, "rho", "Rho 跑過的工單");
		await keeps(() => {
			const t = finishTicket(w, id);
			return t.status === "ready" && t.ranOn === "rho";
		}, "waits for the Rho, not NOVA");
		assert.deepEqual(await sessionDirs(w, "nova"), [], "nothing on NOVA");
		// Tickets off does not stop a ticket that ran on the Rho.
		await finishRunner(w, "rho");
		await runningOn(w, id, "rho");
	});

	test("Rho's Chat off, order Rho → NOVA: New chat's Runner select has no Rho, Auto opens the chat on NOVA, and a new chat sent to the Rho is refused [FOX-121 AC3]", async () => {
		const w = await finishWorld({ order: ["rho", "nova"] });
		assert.deepEqual(await setCapsApi(w, "rho", { chat: false }), {
			...ALL_ON,
			chat: false,
		});
		await finishRunner(w, "nova");
		await finishRunner(w, "rho");
		// The hub refuses a new chat sent to the Rho.
		const d = await finishDevice(w);
		await waitFor(() => d.runner("rho")?.online, "device sees the Rho");
		const direct = await d.command(
			"session.create",
			{ cwd: w.clones.rho, prompt: "FOX-121 straight to the Rho" },
			undefined,
			"rho",
		);
		assert.equal(direct.ok, false, "a new chat sent to the Rho is refused");
		assert.match(direct.error ?? "", /does not take new chats/);
		assert.deepEqual(await sessionDirs(w, "rho"), [], "nothing on the Rho");

		const { page } = await novaPage(w.http, controlSocket(w.paths.nova));
		await toTab(page, "Chat");
		await chatTab(page).getByRole("button", { name: "+ New chat" }).click();
		const form = chatTab(page).locator("section.pane.new");
		await form.getByRole("heading", { name: "New chat" }).waitFor();
		const sel = form.locator("select[name=runner]");
		await sel.locator('option[value="nova"]').waitFor({ state: "attached" });
		const opts = await sel
			.locator("option")
			.evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
		assert.ok(opts.includes(""), `Auto listed: ${JSON.stringify(opts)}`);
		assert.ok(opts.includes("nova"), `NOVA listed: ${JSON.stringify(opts)}`);
		assert.ok(!opts.includes("rho"), `no Rho: ${JSON.stringify(opts)}`);
		await sel.selectOption("");
		await form.getByLabel("Prompt").fill("FOX-121 Auto");
		await button(form, "Start plain chat").click();
		await waitFor(
			async () => (await sessionDirs(w, "nova")).length === 1,
			"the new chat on NOVA",
		);
		assert.deepEqual(await sessionDirs(w, "rho"), [], "nothing on the Rho");
	});

	test("a hub.db from before capabilities (NOVA and Rho, no capability table): after the hub opens it, every runner has Tickets and Chat on in the API, the status frame and both cards [FOX-121 AC4]", async () => {
		const { mkdtemp } = await import("node:fs/promises");
		const { tmpdir } = await import("node:os");
		const dir = await mkdtemp(join(tmpdir(), "fox-e2e-caps-upgrade-"));
		const repos: Repo[] = [{ name: "fox", path: "work/fox" }];
		const deviceKey = await generateSigningKey();
		const dirsOf = async (id: string) => {
			const paths = {
				configDir: join(dir, `${id}-config`),
				stateDir: join(dir, id),
			};
			await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
			await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
			await writeFile(
				join(paths.configDir, "devices.json"),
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
			await mkdir(join(home, "work", "fox"), { recursive: true });
			return {
				paths,
				home,
				pub: (await loadOrCreateRunnerKey(paths.configDir)).pub,
			};
		};
		const nova = await dirsOf("nova");
		const rho = await dirsOf("rho");
		// hub.db as the hub before FOX-121 left it: its runner tables and
		// the migrations it had run; no capability table.
		const db = join(dir, "hub.db");
		const old = new DatabaseSync(db);
		old.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE runners (
				id TEXT PRIMARY KEY,
				pub TEXT NOT NULL UNIQUE,
				name TEXT NOT NULL,
				approved_at TEXT NOT NULL,
				revoked_at TEXT
			);
			CREATE TABLE runner_order (pos INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE);
			CREATE TABLE runner_limits (id TEXT PRIMARY KEY, max INTEGER NOT NULL);
			CREATE TABLE migrations (id TEXT PRIMARY KEY, at TEXT NOT NULL);
		`);
		const ins = old.prepare(
			"INSERT INTO runners (id, pub, name, approved_at) VALUES (?, ?, ?, ?)",
		);
		ins.run("nova", nova.pub, "NOVA", "2026-01-01T00:00:00.000Z");
		ins.run("rho", rho.pub, "Rho", "2026-02-01T00:00:00.000Z");
		old.exec(
			"INSERT INTO runner_order (pos, id) VALUES (0, 'rho'), (1, 'nova')",
		);
		old.exec("INSERT INTO runner_limits (id, max) VALUES ('nova', 2)");
		// The migration a hub before FOX-121 had run (frozen here).
		old
			.prepare("INSERT INTO migrations (id, at) VALUES (?, ?)")
			.run("0001-ticket-images", "2026-03-01T00:00:00.000Z");
		old.close();

		// The hub as main.ts opens it: stores, then the migrations.
		const tickets = new TicketStore(db, undefined, repos);
		const runners = new RunnerStore(db) as CapsStore;
		const mdb = new DatabaseSync(db);
		try {
			migrateHub(mdb, HUB_MIGRATIONS, { snapshot: () => {} });
		} finally {
			mdb.close();
		}
		const caps = (runners.caps as CapsStore["caps"] | undefined)?.call(runners);
		assert.deepEqual(
			caps,
			{ nova: ALL_ON, rho: ALL_ON },
			"RunnerStore.caps(): every runner all on",
		);
		const web = await webDirs();
		await buildWeb(web);
		const hub = await startHub({
			web,
			tickets,
			runners,
			repos,
			scheduleMs: 100,
			offlineGraceMs: 0,
		});
		const live: Runner[] = [];
		stopUpgrade = async () => {
			for (const r of live) await r.stop();
			hub.made.close();
			hub.server.close();
		};
		const listed = await adminApi<Listed>(hub.http, "GET", "/runners");
		assert.equal(listed.status, 200);
		assert.deepEqual(listed.json.caps, { nova: ALL_ON, rho: ALL_ON });
		const runner = new Runner({
			paths: nova.paths,
			repos,
			home: nova.home,
			hubUrl: `${hub.base}/runner/ws`,
			hubHeaders: async () => ({
				"Cf-Access-Jwt-Assertion": await jwt(
					{ common_name: "runner.access" },
					"aud-runner",
				),
			}),
			claude: { bin: process.execPath, prefixArgs: [FAKE] },
			log: (m: string) => {
				if (process.env.FOX_E2E_LOG) console.error(`[nova] ${m}`);
			},
			selfCheckIntervalMs: 150,
			quotaProbeIdleMs: 3_600_000,
		} as unknown as ConstructorParameters<typeof Runner>[0]);
		await runner.start();
		live.push(runner);
		await waitFor(
			() => hub.relay.runnerState("nova").autoStart !== undefined,
			"NOVA online",
		);
		// The status frame's runner views carry them too.
		const d = await connectDevice(hub.base, deviceKey, nova.pub);
		try {
			const views = d.runners as unknown as { id: string; caps?: Caps }[];
			assert.deepEqual(
				Object.fromEntries(views.map((r) => [r.id, r.caps])),
				{ nova: ALL_ON, rho: ALL_ON },
				"the status frame's caps",
			);
		} finally {
			d.close();
		}
		const { page } = await novaPage(hub.http, controlSocket(nova.paths));
		// FOX-177: only an online runner's agents are known to the page (the
		// Rho never came online here), so only NOVA's boxes show.
		assert.deepEqual(await boxesOn(page, ["nova"]), { nova: ALL_ON });
	});

	test("Rho's Tickets unchecked in the matrix: still unchecked after a page reload and after a hub restart on the same hub.db, Chat and NOVA's still checked, and the API agrees [FOX-121 AC5]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		await finishRunner(w, "nova");
		await finishRunner(w, "rho");
		const a = await novaPage(w.http, controlSocket(w.paths.nova));
		const page = a.page;
		assert.deepEqual(await boxesOn(page, ["nova", "rho"]), {
			nova: ALL_ON,
			rho: ALL_ON,
		});
		// No Save button: the change is saved at once, on the Rho's agent.
		await (await capBox(page, "rho", "tickets")).uncheck();
		const agentTickets = () => w.runners.agentSettings().rho?.claude?.tickets;
		await waitFor(
			() => agentTickets() === false,
			"the hub stored the Rho's agent's Tickets off",
			5000,
		);
		const want = { nova: ALL_ON, rho: { ...ALL_ON, tickets: false } };
		await page.reload();
		await page.locator("nav.tabs").waitFor({ state: "visible" });
		assert.deepEqual(
			await boxesOn(page, ["nova", "rho"]),
			want,
			"after a reload",
		);

		await finishHubReboot(w);
		await waitFor(
			() =>
				w.relay.runnerState("nova").online && w.relay.runnerState("rho").online,
			"both runners back on the restarted hub",
		);
		assert.equal(agentTickets(), false, "agentSettings() after");
		const listed = await adminApi<{
			agents: Record<string, { id: string; caps: Caps }[]>;
		}>(w.http, "GET", "/runners");
		assert.deepEqual(
			listed.json.agents.rho?.map((a) => [a.id, a.caps.tickets, a.caps.chat]),
			[["claude", false, true]],
			"the API after the restart",
		);
		await a.refreshHeaders();
		await page.reload();
		await page.locator("nav.tabs").waitFor({ state: "visible" });
		assert.deepEqual(
			await boxesOn(page, ["nova", "rho"]),
			want,
			"after the hub restart",
		);
	});
});
