/**
 * FOX-126 end to end: the small multi-runner problems FOX-106 left. Each test
 * starts its own hub (hub.db file) and seeds the pairing table with the
 * runners it needs: by key (ids derived from the key, 12 hex chars, as a
 * real approval makes them) where the text a runner writes must name a
 * runner, else by a readable id. Every runner has its own home, config and
 * state dir and a clone of one bare `fox-sync` the test owns, and runs fake
 * claude. The device (`DeviceClient`, key in every runner's devices.json)
 * does the protocol half; the page pairs with NOVA.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	parseHubToBrowserFrame,
	type Repo,
	type RunnerId,
	type SigningKey,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import type { Page } from "playwright";
import WebSocket from "ws";
import { DailyStore } from "../../hub/src/daily.ts";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore, runnerIdOf } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import {
	buildWeb,
	closeBrowser,
	openAdmin,
	pairInPage,
	webDirs,
} from "./fixtures/browser.ts";
import type { FinishWorld } from "./fixtures/finish-world.ts";
import { startHub } from "./fixtures/hub.ts";
import { blockAndAnswer } from "./fixtures/reassign.ts";
import { button } from "./fixtures/tickets-ui.ts";
import { git, gitRepo, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const REL = "work/fox";
const HEX12 = /[0-9a-f]{12}/;

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "runner.access" },
		"aud-runner",
	),
});

interface Listed {
	pending: { pub: string; code: string; name: string; since: string }[];
	paired: { id: string; pub: string; name: string; online: boolean }[];
	order: string[];
}

let tmp: string;
const repos: Repo[] = [{ name: "fox", path: REL }];
let deviceKey: SigningKey;
let web: Awaited<ReturnType<typeof webDirs>>;

interface NitWorld {
	dir: string;
	up: string;
	http: string;
	relay: Relay;
	tickets: TicketStore;
	runners: RunnerStore;
	daily: DailyStore;
	/** By label (nova, lab, …): dirs, home, clone, hub id. */
	paths: Record<string, RunnerPaths>;
	homes: Record<string, string>;
	clones: Record<string, string>;
	ids: Record<string, RunnerId>;
	live: Record<string, Runner>;
	device?: DeviceClient;
	close(): Promise<void>;
}
let world: NitWorld | undefined;
let n = 0;

/** A runner's dirs and clone under the world, devices.json trusting the device. */
async function prepNit(w: NitWorld, label: string) {
	const p = {
		configDir: join(w.dir, `${label}-config`),
		stateDir: join(w.dir, label),
	};
	await mkdir(p.configDir, { recursive: true, mode: 0o700 });
	await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(p.configDir, "devices.json"),
		JSON.stringify([
			{ kid: deviceKey.kid, pub: deviceKey.pub, name: "phone", pairedAt: "x" },
		]),
		{ mode: 0o600 },
	);
	w.paths[label] = p;
	const home = join(w.dir, `${label}-home`);
	const clone = join(home, REL);
	await mkdir(join(home, "work"), { recursive: true });
	execFileSync("git", ["clone", "-q", "-o", "fox-sync", w.up, clone]);
	git(clone, "config", "user.email", "t@example.invalid");
	git(clone, "config", "user.name", "t");
	w.homes[label] = home;
	w.clones[label] = clone;
}

const pubOf = async (w: NitWorld, label: string) =>
	(await loadOrCreateRunnerKey(w.paths[label].configDir)).pub;

/**
 * A hub on `<dir>/hub.db` with the runners in `seed` approved (`[label,
 * name]`): with `hexIds` their ids come from their keys (12 hex chars),
 * else the label is the id. `extra`: dirs only (pending runners).
 * `fillers`: that many more approved records (made-up keys, no runner),
 * `revokedFillers` of them revoked.
 */
async function nitWorld(o: {
	seed: [string, string][];
	hexIds?: boolean;
	extra?: string[];
	fillers?: number;
	revokedFillers?: number;
}): Promise<NitWorld> {
	const dir = join(tmp, `w${++n}`);
	await mkdir(dir, { recursive: true });
	const work = gitRepo(join(dir, "seed"));
	const up = join(dir, "up.git");
	execFileSync("git", ["clone", "-q", "--bare", work, up]);
	// Approval times one second apart: the seed first, in its order.
	let tick = 0;
	const runners = new RunnerStore(join(dir, "hub.db"), () =>
		new Date(Date.UTC(2026, 0, 1) + tick++ * 1000).toISOString(),
	);
	const tickets = new TicketStore(join(dir, "hub.db"), undefined, repos);
	const daily = new DailyStore(join(dir, "hub.db"));
	const w = {
		dir,
		up,
		tickets,
		runners,
		daily,
		paths: {},
		homes: {},
		clones: {},
		ids: {},
		live: {},
	} as unknown as NitWorld;
	for (const [label, name] of o.seed) {
		await prepNit(w, label);
		const pub = await pubOf(w, label);
		const id = o.hexIds ? runnerIdOf(pub) : label;
		runners.add(pub, name, id);
		w.ids[label] = id;
	}
	for (const label of o.extra ?? []) await prepNit(w, label);
	const fillers = o.fillers ?? 0;
	for (let i = 0; i < fillers; i++) {
		const pub = (await generateSigningKey()).pub;
		runners.add(pub, `Spare ${i + 1}`);
		if (i < (o.revokedFillers ?? 0)) runners.remove(pub);
	}
	const hub = await startHub({
		web,
		tickets,
		runners,
		daily,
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

/** A Runner for `label`'s dirs; `name` is its hint (RUNNER_NAME). */
function nitRunner(w: NitWorld, label: string, o: { name?: string } = {}) {
	return new Runner({
		paths: w.paths[label],
		repos,
		home: w.homes[label],
		hubUrl: `${w.http.replace(/^http:/, "ws:")}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m: string) => {
			if (process.env.FOX_E2E_LOG) console.error(`[${label}] ${m}`);
		},
		selfCheckIntervalMs: 150,
		quotaProbeIdleMs: 3_600_000,
		...(o.name !== undefined && { name: o.name }),
	} as unknown as ConstructorParameters<typeof Runner>[0]);
}

const stateOf = (w: NitWorld, id: RunnerId) =>
	(
		w.relay.runnerState as unknown as (id: string) => {
			online: boolean;
			autoStart?: boolean;
		}
	)(id);

/** Starts runner `label` and waits until the hub has it online and reported. */
async function upNit(w: NitWorld, label: string) {
	const r = nitRunner(w, label);
	await r.start();
	w.live[label] = r;
	const id = w.ids[label];
	await waitFor(
		() => stateOf(w, id).autoStart !== undefined,
		`${label} online and reported`,
	);
	return r;
}

/** An owner call to /admin/api (write calls carry X-Fox). */
async function ownerApi<T = unknown>(
	w: NitWorld,
	method: string,
	path: string,
	body?: unknown,
): Promise<{ status: number; json: T & { error?: string } }> {
	const res = await fetch(`${w.http}/admin/api${path}`, {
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
const listedOf = async (w: NitWorld) =>
	(await ownerApi<Listed>(w, "GET", "/runners")).json;

/** The owner's device, NOVA's key pinned (as after pairing). */
async function nitDevice(w: NitWorld): Promise<DeviceClient> {
	const d = await DeviceClient.connect(
		`${w.http.replace(/^http:/, "ws:")}/admin/ws`,
		await ownerHeaders(),
		deviceKey,
		[{ id: w.ids.nova, pub: await pubOf(w, "nova") }],
	);
	w.device = d;
	return d;
}
const seesOnline = (d: DeviceClient, id: RunnerId) =>
	waitFor(() => d.isOnline(id), `the device sees ${id} online`);

/** The owner pauses runner `label`'s auto-start from the device. */
async function pauseNit(w: NitWorld, d: DeviceClient, label: string) {
	const id = w.ids[label];
	await seesOnline(d, id);
	const a = await d.command("runner.autostart", { on: false }, undefined, id);
	assert.equal(a.ok, true, a.error ?? "");
	await waitFor(
		() => stateOf(w, id).autoStart === false,
		`${label} auto-start paused`,
	);
}

/** A ready ticket on the listed repo, approved by the device. */
async function readyTicket(w: NitWorld, title: string): Promise<number> {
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
const ticketOf = (w: NitWorld, id: number) => w.tickets.get(id) as Ticket;
const startOn = (w: NitWorld, id: number, sid: string, on: RunnerId) =>
	(w.tickets.start as (id: number, s: string, on?: string) => Ticket)(
		id,
		sid,
		on,
	);

/** Every event text of ticket `id` matching `re`. */
const eventsMatching = (w: NitWorld, id: number, re: RegExp) =>
	w.tickets
		.events(id)
		.map((e) => JSON.stringify(e))
		.filter((s) => re.test(s));

/** A page on the world's hub, paired with its NOVA runner. */
async function novaPage(w: NitWorld) {
	const a = await openAdmin(w.http, ownerHeaders);
	await pairInPage(
		a.page,
		controlSocket(w.paths.nova),
		"Playwright",
		w.ids.nova,
	);
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	return a;
}
const openTab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true }).click();
const runnersPane = (page: Page) => page.locator("fox-app main > fox-runners");

/** The first `{t:"runner"}` frame a fresh /admin/ws gets, as sent. */
async function firstRunnerFrame(w: NitWorld): Promise<string> {
	const ws = new WebSocket(`${w.http.replace(/^http:/, "ws:")}/admin/ws`, {
		headers: await ownerHeaders(),
	});
	try {
		return await new Promise<string>((resolve, reject) => {
			const t = setTimeout(() => reject(new Error("no runner frame")), 5000);
			ws.on("message", (d) => {
				const raw = String(d);
				if (JSON.parse(raw).t === "runner") {
					clearTimeout(t);
					resolve(raw);
				}
			});
			ws.once("error", reject);
		});
	} finally {
		ws.close();
	}
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-runner-nits-"));
	deviceKey = await generateSigningKey();
	web = await webDirs();
	await buildWeb(web);
});

afterEach(async () => {
	await world?.close();
	world = undefined;
});

after(async () => {
	await closeBrowser();
	if (!process.env.FOX_KEEP) await rm(tmp, { recursive: true, force: true });
	await rm(web.distDir, { recursive: true, force: true });
});

describe("multi-runner nits left by FOX-106 (FOX-126)", () => {
	test("start.refused names the runner: NOVA asked to start a ticket that ran on Lab writes Lab, no hex id [FOX-126 AC1]", async () => {
		const w = await nitWorld({
			seed: [
				["nova", "NOVA"],
				["lab", "Lab"],
			],
			hexIds: true,
		});
		assert.match(w.ids.lab, /^[0-9a-f]{12}$/, "Lab's id is from its key");
		await upNit(w, "nova");
		await upNit(w, "lab");
		const d = await nitDevice(w);
		// Lab must not start it itself: the start asked of NOVA is the test.
		await pauseNit(w, d, "lab");
		const id = await readyTicket(w, "Lab 上跑過");
		const sid = `lab-old-${id}`;
		startOn(w, id, sid, w.ids.lab);
		await blockAndAnswer(w as unknown as FinishWorld, deviceKey, id, sid);
		assert.equal(ticketOf(w, id).status, "ready");
		assert.equal(ticketOf(w, id).ranOn, w.ids.lab);

		const ack = await d.command(
			"session.create",
			{ cwd: REL, prompt: "Start.", ticket: id },
			15_000,
			w.ids.nova,
		);
		assert.equal(ack.ok, false, "NOVA does not start Lab's ticket");
		const said = await waitFor(
			() => eventsMatching(w, id, /another runner/)[0],
			"the start.refused note",
		);
		assert.equal(ticketOf(w, id).status, "ready");
		assert.match(said, /\bLab\b/, `names Lab: ${said}`);
		assert.doesNotMatch(said, HEX12, `no hex id: ${said}`);
	});

	test("the Accept refusal names the runner: NOVA handed Accept of a ticket that ran on Lab says Lab, no hex id [FOX-126 AC2]", async () => {
		const w = await nitWorld({
			seed: [
				["nova", "NOVA"],
				["lab", "Lab"],
			],
			hexIds: true,
		});
		await upNit(w, "nova");
		const d = await nitDevice(w);
		await seesOnline(d, w.ids.nova);
		const id = await readyTicket(w, "Lab 交付了");
		const sid = `lab-hand-${id}`;
		startOn(w, id, sid, w.ids.lab);
		const head = git(w.up, "rev-parse", "main");
		w.tickets.sessionOp(id, sid, "status", {
			status: "review",
			branch: "fox/hand",
			head,
		});
		const t = ticketOf(w, id);
		assert.equal(t.status, "review");
		await d.request(
			"ticket.accept",
			{ ticket: id, conflictAuth: await d.conflictGrant(t) },
			w.ids.nova,
		);
		const said = await waitFor(
			() => eventsMatching(w, id, /another runner/)[0],
			"the Accept refusal",
			10_000,
		);
		assert.equal(ticketOf(w, id).status, "review");
		assert.match(said, /\bLab\b/, `names Lab: ${said}`);
		assert.doesNotMatch(said, HEX12, `no hex id: ${said}`);
	});

	test("two pending runners with the same name hint: the Runner tab prefills different names and approving both in order succeeds [FOX-126 AC3]", async () => {
		const w = await nitWorld({
			seed: [
				["nova", "NOVA"],
				["rho", "Rho"],
			],
			extra: ["box1", "box2"],
		});
		await upNit(w, "nova");
		const a = await novaPage(w);
		const page = a.page;
		await openTab(page, "Runners");
		for (const label of ["box1", "box2"]) {
			const r = nitRunner(w, label, { name: "Lab" });
			await r.start();
			w.live[label] = r;
		}
		const pend = await waitFor(async () => {
			const l = (await listedOf(w)).pending;
			return l.length === 2 && l;
		}, "both wait for approval");
		const rows = pend.map((p) =>
			runnersPane(page)
				.locator("li.runner.pending")
				.filter({ hasText: p.code }),
		);
		const shown: string[] = [];
		for (const row of rows) {
			await row.waitFor({ timeout: 10_000 });
			shown.push(await row.locator("input[name=name]").inputValue());
		}
		assert.notEqual(
			shown[0],
			shown[1],
			`prefilled names differ: ${JSON.stringify(shown)}`,
		);
		assert.ok(shown.includes("Lab"), JSON.stringify(shown));
		for (const row of rows) {
			await button(row, "Approve").click();
			await waitFor(
				async () => (await row.count()) === 0,
				"the row leaves the pending list",
			);
		}
		const paired = await waitFor(async () => {
			const p = (await listedOf(w)).paired;
			return p.length === 4 && p;
		}, "both approved");
		assert.deepEqual(
			paired
				.map((p) => p.name)
				.filter((x) => !["NOVA", "Rho"].includes(x))
				.toSorted(),
			shown.toSorted(),
		);
	});

	test("daily test settings name a revoked runner: on first load the Runner select shows <name> (revoked) as its value [FOX-126 AC4]", async () => {
		const w = await nitWorld({
			seed: [
				["nova", "NOVA"],
				["lab", "Lab"],
			],
		});
		w.daily.setSettings({ runner: "lab", time: "03:30" });
		const rev = await ownerApi(
			w,
			"DELETE",
			`/runners/${encodeURIComponent(await pubOf(w, "lab"))}`,
		);
		assert.equal(rev.status, 200, rev.json.error ?? "");
		await upNit(w, "nova");
		const a = await novaPage(w);
		const page = a.page;
		await openTab(page, "Daily tests");
		const box = page.locator("fox-daily");
		await box.waitFor({ state: "visible" });
		await box.getByText("Daily at 03:30").waitFor({ timeout: 10_000 });
		// Its own form; the Weekly check section has another (FOX-261).
		const select = box.locator(":scope > fox-form").getByLabel("Runner");
		const options = await select.locator("option").allTextContents();
		assert.ok(
			options.includes("Lab (revoked)"),
			`an option Lab (revoked): ${JSON.stringify(options)}`,
		);
		assert.equal(await select.inputValue(), "lab", "Lab is selected");
		assert.equal(
			await select.locator("option:checked").textContent(),
			"Lab (revoked)",
		);
	});

	test("over 50 runner records, some revoked: the browser accepts the runner frame (runners and order at most 50, order within runners) and the Runner tab lists runners [FOX-126 AC5]", async () => {
		const w = await nitWorld({
			seed: [["nova", "NOVA"]],
			fillers: 58,
			revokedFillers: 4,
		});
		assert.equal(w.runners.all().length, 59);
		await upNit(w, "nova");
		const raw = await firstRunnerFrame(w);
		const f = JSON.parse(raw) as {
			runners: { id: string }[];
			order: string[];
		};
		assert.ok(f.runners.length <= 50, `runners: ${f.runners.length}`);
		assert.ok(f.order.length <= 50, `order: ${f.order.length}`);
		const ids = new Set(f.runners.map((r) => r.id));
		assert.deepEqual(
			f.order.filter((id) => !ids.has(id)),
			[],
			"order lists only runners in the frame",
		);
		assert.notEqual(
			parseHubToBrowserFrame(raw),
			undefined,
			"the browser's parse takes it",
		);
		const a = await novaPage(w);
		await openTab(a.page, "Runners");
		const nova = runnersPane(a.page).locator(
			`article.runner-card[data-runner="nova"]`,
		);
		await nova.waitFor({ timeout: 10_000 });
		assert.ok(
			(await runnersPane(a.page).locator("article.runner-card").count()) > 1,
			"the tab lists runners",
		);
	});

	test("a ticket pinned to A by the scheduler, A filled by a manual start: the pinned ticket is started by B [FOX-126 AC6]", async () => {
		const w = await nitWorld({
			seed: [
				["nova", "NOVA"],
				["lab", "Lab"],
			],
		});
		const order = await ownerApi(w, "PUT", "/runners/order", {
			order: ["nova", "lab"],
		});
		assert.equal(order.status, 200, order.json.error ?? "");
		for (const id of ["nova", "lab"]) {
			const set = await ownerApi(w, "PUT", `/runners/${id}/settings`, {
				limit: 1,
			});
			assert.equal(set.status, 200, set.json.error ?? "");
		}
		await upNit(w, "nova");
		await upNit(w, "lab");
		const d = await nitDevice(w);
		await seesOnline(d, "nova");
		await seesOnline(d, "lab");
		// The scheduler's ask of NOVA for the pinned ticket is lost on the
		// way (NOVA has not started it yet): it stays pinned to NOVA.
		let pinned = -1;
		const asked: { to: string; ticket: number }[] = [];
		const toRunner = w.relay.toRunner.bind(w.relay);
		w.relay.toRunner = ((to, f) => {
			if (f.t === "start") asked.push({ to, ticket: f.ticket });
			if (f.t === "start" && f.ticket === pinned && to === "nova") return true;
			return toRunner(to, f);
		}) as typeof w.relay.toRunner;
		pinned = await readyTicket(w, "被 pin 的工單");
		await waitFor(
			() => asked.some((x) => x.ticket === pinned && x.to === "nova"),
			"the scheduler asks NOVA for it",
		);
		assert.equal(ticketOf(w, pinned).status, "ready");
		// The owner starts another ticket on NOVA by hand: NOVA is full.
		const other = await readyTicket(w, "手動開工的工單");
		const ack = await d.command(
			"session.create",
			{ cwd: REL, prompt: "Start.", ticket: other },
			15_000,
			"nova",
		);
		assert.equal(ack.ok, true, ack.error ?? "");
		await waitFor(() => {
			const t = ticketOf(w, other);
			return t.status === "running" && t.ranOn === "nova";
		}, "the manual start runs on NOVA");
		await waitFor(
			() => {
				const t = ticketOf(w, pinned);
				return t.status === "running" && t.ranOn === "lab";
			},
			"the pinned ticket starts on Lab",
			15_000,
		);
	});
});
