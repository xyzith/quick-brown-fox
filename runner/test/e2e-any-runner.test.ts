/**
 * FOX-106 end to end: runners are no longer the two slots NOVA and Rho but
 * one per approved pairing record (a runner id plus a name), as many as the
 * owner approves. Each test starts its own hub (hub.db file) and seeds the
 * pairing table with the runners it needs (`RunnerStore.add(pub, name,
 * id)`); every runner has its own home, config and state dir and a clone of
 * one bare canonical copy (`fox-sync`) the test owns, and runs fake claude.
 * The page is paired with NOVA (and from a runner's card with another one
 * where the test commands it from the page); the device (`DeviceClient`,
 * key in every runner's devices.json) does the protocol half.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	OFFLINE_GRACE_MS,
	type Repo,
	type SigningKey,
	signAuthorization,
	type Ticket,
	type TicketOpFrame,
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
import type { FinishWorld } from "./fixtures/finish-world.ts";
import { startHub } from "./fixtures/hub.ts";
import { blockAndAnswer } from "./fixtures/reassign.ts";
import {
	button,
	detailSub,
	openTicket,
	reloadTickets,
	ticketDetail,
	ticketList,
} from "./fixtures/tickets-ui.ts";
import { git, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const REL = "work/fox";
const MIN = 60_000;

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "runner.access" },
		"aud-runner",
	),
});

/** A runner as the hub's browser frame lists it (FOX-106). */
interface RunnerView {
	id: string;
	name: string;
	online: boolean;
	limit?: number;
	revoked?: boolean;
	autoStart?: boolean;
}
/** What FOX-106 adds to the device: the runner list and per-runner keys. */
type AnyDevice = DeviceClient & {
	runners?: RunnerView[];
	keyMismatch(id: string): boolean;
	trust(id: string): Promise<void>;
};
interface Listed {
	pending: { pub: string; code: string; name: string; since: string }[];
	paired: {
		id: string;
		pub: string;
		code: string;
		name: string;
		online: boolean;
	}[];
	order: string[];
	limits: Record<string, number>;
}

let tmp: string;
const repos: Repo[] = [{ name: "fox", path: REL }];
let deviceKey: SigningKey;
let web: Awaited<ReturnType<typeof webDirs>>;

/** How far the hub's clock is ahead of the real one (AC6). */
let skew = 0;
const hubNow = () => Date.now() + skew;

interface AnyWorld {
	dir: string;
	/** The bare canonical copy every clone's fox-sync points at. */
	up: string;
	http: string;
	relay: Relay;
	tickets: TicketStore;
	runners: RunnerStore;
	paths: Record<string, RunnerPaths>;
	homes: Record<string, string>;
	clones: Record<string, string>;
	live: Record<string, Runner>;
	/** Ticket ops the hub got from runners, in order. */
	ops: { op: string; ticket?: number; from: string }[];
	device?: AnyDevice;
	close(): Promise<void>;
}
let world: AnyWorld | undefined;
let n = 0;

/** A runner's dirs and clone under the world (config, state, home), devices.json trusting the device. */
async function prepRunner(w: AnyWorld, id: string, configName = id) {
	const p = {
		configDir: join(w.dir, `${configName}-config`),
		stateDir: join(w.dir, id),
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
	w.paths[id] = p;
	if (!w.homes[id]) {
		const home = join(w.dir, `${id}-home`);
		const clone = join(home, REL);
		await mkdir(join(home, "work"), { recursive: true });
		execFileSync("git", ["clone", "-q", "-o", "fox-sync", w.up, clone]);
		git(clone, "config", "user.email", "t@example.invalid");
		git(clone, "config", "user.name", "t");
		w.homes[id] = home;
		w.clones[id] = clone;
	}
	return p;
}

const pubOf = async (w: AnyWorld, id: string) =>
	(await loadOrCreateRunnerKey(w.paths[id].configDir)).pub;

/**
 * A hub on `<dir>/hub.db` with the runners in `seed` approved (`[id,
 * name]`, ids kept as given) and dirs made for those in `extra` (approved
 * by the test itself). `graceMs` is the hub's offline grace (default 0:
 * an offline runner first in the order holds nothing up).
 */
async function anyWorld(
	o: {
		seed?: [string, string][];
		extra?: string[];
		graceMs?: number;
		clock?: boolean;
	} = {},
): Promise<AnyWorld> {
	const dir = join(tmp, `w${++n}`);
	await mkdir(dir, { recursive: true });
	const work = join(dir, "seed");
	await mkdir(work, { recursive: true });
	git(work, "init", "-q", "-b", "main");
	git(work, "config", "user.email", "t@example.invalid");
	git(work, "config", "user.name", "t");
	await writeFile(join(work, "a.txt"), "a\n");
	git(work, "add", ".");
	git(work, "commit", "-qm", "init");
	const up = join(dir, "up.git");
	execFileSync("git", ["clone", "-q", "--bare", work, up]);
	const runners = new RunnerStore(join(dir, "hub.db"));
	const tickets = new TicketStore(join(dir, "hub.db"), undefined, repos);
	const w = {
		dir,
		up,
		tickets,
		runners,
		paths: {},
		homes: {},
		clones: {},
		live: {},
		ops: [],
	} as unknown as AnyWorld;
	const seed = o.seed ?? [
		["nova", "NOVA"],
		["rho", "Rho"],
		["lab", "Lab"],
	];
	for (const [id, name] of seed) {
		await prepRunner(w, id);
		// FOX-106: add(pub, name, id?); no role any more.
		(runners.add as (pub: string, name: string, id?: string) => unknown)(
			await pubOf(w, id),
			name,
			id,
		);
	}
	for (const id of o.extra ?? []) await prepRunner(w, id);
	const hub = await startHub({
		web,
		tickets,
		runners,
		repos,
		scheduleMs: 100,
		offlineGraceMs: o.graceMs ?? 0,
		...(o.clock && { now: hubNow }),
	});
	const onTicket = hub.relay.onTicket;
	hub.relay.onTicket = ((f: TicketOpFrame, from: string) => {
		w.ops.push({
			op: f.op,
			...(f.ticket !== undefined && { ticket: f.ticket }),
			from,
		});
		return (
			onTicket as ((f: TicketOpFrame, from: string) => unknown) | undefined
		)?.(f, from);
	}) as typeof hub.relay.onTicket;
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

/** A Runner for `id`'s dirs; `name` is its hint (RUNNER_NAME), no role (FOX-106). */
function makeAny(
	w: AnyWorld,
	id: string,
	o: { name?: string; paths?: RunnerPaths } = {},
) {
	return new Runner({
		paths: o.paths ?? w.paths[id],
		repos,
		home: w.homes[id],
		hubUrl: `${w.http.replace(/^http:/, "ws:")}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m: string) => {
			if (process.env.FOX_E2E_LOG) console.error(`[${id}] ${m}`);
		},
		selfCheckIntervalMs: 150,
		quotaProbeIdleMs: 3_600_000,
		...(o.name !== undefined && { name: o.name }),
	} as unknown as ConstructorParameters<typeof Runner>[0]);
}

const stateOf = (w: AnyWorld, id: string) =>
	(
		w.relay.runnerState as unknown as (id: string) => {
			online: boolean;
			autoStart?: boolean;
		}
	)(id);

/** Starts runner `id` and waits until the hub has it online and reported. */
async function bring(w: AnyWorld, id: string, o: { name?: string } = {}) {
	const r = makeAny(w, id, o);
	await r.start();
	w.live[id] = r;
	await waitFor(
		() => stateOf(w, id).autoStart !== undefined,
		`${id} online and reported`,
	);
	return r;
}

async function takeOff(w: AnyWorld, id: string) {
	await w.live[id]?.stop();
	delete w.live[id];
	await waitFor(() => !stateOf(w, id).online, `${id} offline`);
}

/** An owner call to /admin/api (write calls carry X-Fox). */
async function adminApi<T = unknown>(
	w: AnyWorld,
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
const listed = async (w: AnyWorld) =>
	(await adminApi<Listed>(w, "GET", "/runners")).json;
const pairedId = async (w: AnyWorld, name: string) =>
	(await listed(w)).paired.find((p) => p.name === name)?.id;

/** The owner's device, NOVA's key pinned (as after pairing). */
async function deviceFor(w: AnyWorld): Promise<AnyDevice> {
	const d = (await DeviceClient.connect(
		`${w.http.replace(/^http:/, "ws:")}/admin/ws`,
		await ownerHeaders(),
		deviceKey,
		[{ id: "nova", pub: await pubOf(w, "nova") }],
	)) as AnyDevice;
	w.device = d;
	return d;
}
const deviceSees = (d: AnyDevice, id: string) =>
	waitFor(
		() => d.runners?.find((r) => r.id === id)?.online,
		`the device sees ${id} online`,
	);

/** The owner pauses runner `id`'s auto-start from the device. */
async function pauseOn(w: AnyWorld, d: AnyDevice, id: string) {
	await deviceSees(d, id);
	const a = await (
		d.command as unknown as (
			t: string,
			b: unknown,
			ms?: number,
			to?: string,
		) => Promise<{ ok: boolean; error?: string }>
	).call(d, "runner.autostart", { on: false }, undefined, id);
	assert.equal(a.ok, true, a.error ?? "");
	await waitFor(
		() => stateOf(w, id).autoStart === false,
		`${id} auto-start paused`,
	);
}

/** A ready ticket on the listed repo, approved by the device. */
async function readyFor(w: AnyWorld, title: string): Promise<number> {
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
const ticketOf = (w: AnyWorld, id: number) => w.tickets.get(id) as Ticket;

/** A ready ticket that ran on `on` and came back to ready (blocker answered). */
async function backOn(w: AnyWorld, on: string, title: string) {
	const id = await readyFor(w, title);
	const sid = `${on}-old-${id}`;
	(w.tickets.start as (id: number, s: string, on?: string) => Ticket)(
		id,
		sid,
		on,
	);
	await blockAndAnswer(w as unknown as FinishWorld, deviceKey, id, sid);
	assert.equal(ticketOf(w, id).status, "ready");
	assert.equal(ticketOf(w, id).ranOn, on);
	return id;
}

const runsOn = (w: AnyWorld, id: number, on: string) =>
	waitFor(() => {
		const t = ticketOf(w, id);
		return t.status === "running" && t.ranOn === on;
	}, `ticket ${id} running on ${on}`);
const waits = (w: AnyWorld, id: number) => ticketOf(w, id).status === "ready";

/** `f` stays true for `ms` (the scheduler ticks every 100ms). */
async function keeps(
	f: () => boolean | Promise<boolean>,
	what: string,
	ms = 800,
) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(20))
		assert.ok(await f(), what);
}

/** A page on the world's hub, paired with its NOVA runner. */
async function pairedNova(w: AnyWorld) {
	const a = await openAdmin(w.http, ownerHeaders);
	await pairInPage(a.page, controlSocket(w.paths.nova), "Playwright", "nova");
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	return a;
}
const toTab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true }).click();
const runnersPane = (page: Page) => page.locator("fox-app main > fox-runners");
const cardFor = (page: Page, id: string) =>
	runnersPane(page).locator(`article.runner-card[data-runner="${id}"]`);
const allCards = (page: Page) =>
	runnersPane(page).locator("article.runner-card");
const runnersToast = (page: Page) =>
	runnersPane(page).locator("fox-toast .text");
const headerStatus = (page: Page) => page.locator("fox-runner-status");
const lineOf = (page: Page, id: string) =>
	ticketList(page).locator(`div.autostart[data-runner="${id}"]`);
const chatTab = (page: Page) => page.locator("fox-app main > fox-chat");

/** Pairs the page with runner `id` from its card in the Runner tab. */
async function pairFromCard(page: Page, w: AnyWorld, id: string) {
	await toTab(page, "Runners");
	// Pair is in the Details dialog (FOX-165); it closes the dialog itself.
	const details = await runnerDetails(cardFor(page, id));
	await button(details, "Pair with this browser").click({
		timeout: 10_000,
	});
	await pairInPage(page, controlSocket(w.paths[id]), `Playwright ${id}`);
}

const textIn = async (l: Locator) =>
	((await l.textContent()) ?? "").replace(/\s+/g, " ").trim();
const showsIn = (l: Locator, want: RegExp, what: string, ms = 5000) =>
	waitFor(async () => want.test(await textIn(l)), what, ms).catch(
		async (e: Error) => {
			throw new Error(
				`${e.message}; shows ${JSON.stringify(await textIn(l).catch(() => "?"))}`,
			);
		},
	);

/**
 * The Rename form in a card's Details dialog: opens it, types `name`,
 * saves, closes the dialog (Esc) so the rest of the page works again.
 */
async function renameOn(page: Page, id: string, name: string) {
	const details = await runnerDetails(cardFor(page, id));
	await button(details, "Rename").click();
	const form = details.locator("form:has(input[name=name])");
	await form.locator("input[name=name]").fill(name);
	await button(form, "Save").click();
	await page.keyboard.press("Escape");
	await details.waitFor({ state: "hidden", timeout: 5000 });
}

/**
 * A ticket that ran on `on` and was handed in, as a runner's hand-in
 * leaves it: a branch off fox-sync's main writing `file`, pushed, the hub
 * holding its delivery.
 */
async function handInOn(
	w: AnyWorld,
	on: string,
	title: string,
	file: string,
	text: string,
) {
	const id = await readyFor(w, title);
	const sid = `${on}-hand-${id}`;
	(w.tickets.start as (id: number, s: string, on?: string) => Ticket)(
		id,
		sid,
		on,
	);
	const dir = w.clones[on];
	const branch = `fox/hand-${id}`;
	git(dir, "fetch", "-q", "fox-sync");
	git(dir, "branch", "-q", branch, "fox-sync/main");
	const wt = join(w.dir, `wt-${id}`);
	git(dir, "worktree", "add", "-q", wt, branch);
	await writeFile(join(wt, file), text);
	git(wt, "add", ".");
	git(wt, "commit", "-qm", `${title}: ${file}`);
	const head = git(wt, "rev-parse", "HEAD");
	git(wt, "push", "-q", "fox-sync", `+${branch}:${branch}`);
	git(dir, "worktree", "remove", "--force", wt);
	w.tickets.sessionOp(id, sid, "status", { status: "review", branch, head });
	return { id, branch, head };
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-any-runner-"));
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

describe("any number of runners, one per pairing record (FOX-106)", () => {
	test("NOVA and Rho paired: a third runner approved as Lab disconnects neither, and the Runner tab shows three online cards [FOX-106 AC1]", async () => {
		const w = await anyWorld({
			seed: [
				["nova", "NOVA"],
				["rho", "Rho"],
			],
			extra: ["lab"],
		});
		await bring(w, "nova");
		await bring(w, "rho");
		const a = await pairedNova(w);
		let dropped = "";
		const watch = setInterval(() => {
			for (const id of ["nova", "rho"])
				if (!stateOf(w, id).online) dropped ||= id;
		}, 5);
		watch.unref();
		const close = w.close;
		w.close = async () => {
			clearInterval(watch);
			await close();
		};
		const lab = makeAny(w, "lab", { name: "Lab" });
		await lab.start();
		w.live.lab = lab;
		const pending = await waitFor(
			async () => (await listed(w)).pending.find((p) => p.name === "Lab"),
			"Lab waits for approval",
		);
		const ok = await adminApi(
			w,
			"POST",
			`/runners/${encodeURIComponent(pending.pub)}/approve`,
			{ name: "Lab" },
		);
		assert.equal(ok.status, 200, ok.json.error ?? "");
		const labId = await waitFor(
			async () => pairedId(w, "Lab"),
			"Lab in the paired list",
		);
		await waitFor(() => stateOf(w, labId).online, "Lab online");
		await sleep(800);
		clearInterval(watch);
		assert.equal(dropped, "", `${dropped} was disconnected`);
		await toTab(a.page, "Runners");
		for (const [id, name] of [
			["nova", "NOVA"],
			["rho", "Rho"],
			[labId, "Lab"],
		]) {
			const card = cardFor(a.page, id);
			await card.waitFor({ timeout: 5000 });
			await showsIn(
				card.locator(".runner-online"),
				/^online$/,
				`${name} online`,
			);
			assert.match(await textIn(card), new RegExp(name));
		}
		assert.equal(await allCards(a.page).count(), 3, "three cards");
	});

	test("a second runner approved as Lab or Rho renamed to Lab is refused as a duplicate; Rho renamed to Berry shows Berry on its card, header, session tag, 工單 line and ran on [FOX-106 AC2]", async () => {
		const w = await anyWorld({ extra: ["spare"] });
		await bring(w, "nova");
		await bring(w, "rho");
		await bring(w, "lab");
		// Another runner asks to be approved as Lab.
		const spare = makeAny(w, "spare", { name: "Lab" });
		await spare.start();
		w.live.spare = spare;
		const p = await waitFor(
			async () => (await listed(w)).pending[0],
			"the spare waits",
		);
		const dup = await adminApi(
			w,
			"POST",
			`/runners/${encodeURIComponent(p.pub)}/approve`,
			{ name: "Lab" },
		);
		assert.equal(dup.status, 400);
		assert.match(dup.json.error ?? "", /already/);
		const ren = await adminApi(w, "PUT", "/runners/rho/name", { name: "Lab" });
		assert.equal(ren.status, 400);
		assert.match(ren.json.error ?? "", /already/);
		assert.equal(
			(await listed(w)).paired.find((r) => r.id === "rho")?.name,
			"Rho",
		);

		const d = await deviceFor(w);
		await deviceSees(d, "rho");
		const { sessionId } = await d.request<
			{ sessionId: string },
			"session.create"
		>("session.create", { cwd: REL, prompt: "on the Rho" }, "rho" as never);
		const t = await readyFor(w, "Rho 上跑過");
		(w.tickets.start as (id: number, s: string, on?: string) => Ticket)(
			t,
			"rho-x",
			"rho",
		);
		const a = await pairedNova(w);
		const page = a.page;
		await pairFromCard(page, w, "rho");
		// The page refuses a duplicate too, in the tab's toast.
		await toTab(page, "Runners");
		await renameOn(page, "rho", "Lab");
		await showsIn(runnersToast(page), /already/, "the duplicate is said");
		await renameOn(page, "rho", "Berry");
		await waitFor(
			async () =>
				(await listed(w)).paired.find((r) => r.id === "rho")?.name === "Berry",
			"stored as Berry",
		);
		await showsIn(cardFor(page, "rho"), /Berry/, "the card says Berry");
		await showsIn(headerStatus(page), /Berry online/, "the header says Berry");
		await openTicket(page, t);
		await showsIn(detailSub(page), /ran on Berry/, "ran on Berry");
		await reloadTickets(page);
		await showsIn(lineOf(page, "rho"), /^Berry: /, "the 工單 line says Berry");
		await toTab(page, "Chat");
		await showsIn(
			chatTab(page).locator(
				`button.session[data-session="${sessionId}"] fox-tag.on-runner`,
			),
			/^Berry$/,
			"the session's tag says Berry",
			10_000,
		);
	});

	test("order NOVA → Rho → Lab, each limit 1 and auto-start on: three ready tickets start one on each, and each detail says ran on its name [FOX-106 AC3]", async () => {
		const w = await anyWorld();
		const order = await adminApi(w, "PUT", "/runners/order", {
			order: ["nova", "rho", "lab"],
		});
		assert.equal(order.status, 200, order.json.error ?? "");
		for (const id of ["nova", "rho", "lab"]) {
			const set = await adminApi(w, "PUT", `/runners/${id}/settings`, {
				limit: 1,
			});
			assert.equal(set.status, 200, set.json.error ?? "");
		}
		await bring(w, "nova");
		await bring(w, "rho");
		await bring(w, "lab");
		const a = await pairedNova(w);
		const ids = [
			await readyFor(w, "第一張"),
			await readyFor(w, "第二張"),
			await readyFor(w, "第三張"),
		];
		await waitFor(
			() => ids.every((id) => ticketOf(w, id).status === "running"),
			"all three running",
		);
		assert.deepEqual(ids.map((id) => ticketOf(w, id).ranOn).toSorted(), [
			"lab",
			"nova",
			"rho",
		]);
		const names: Record<string, string> = {
			nova: "NOVA",
			rho: "Rho",
			lab: "Lab",
		};
		for (const id of ids) {
			await openTicket(a.page, id);
			await showsIn(
				detailSub(a.page),
				new RegExp(`ran on ${names[ticketOf(w, id).ranOn as string]}\\b`),
				`ticket ${id}'s runner name`,
			);
		}
	});

	test("Lab's limit set to 2 on its card: after a reload Lab shows 2 and the others 1, and Lab runs two tickets at once [FOX-106 AC4]", async () => {
		const w = await anyWorld();
		for (const id of ["nova", "rho", "lab"]) {
			const set = await adminApi(w, "PUT", `/runners/${id}/settings`, {
				limit: 1,
			});
			assert.equal(set.status, 200, set.json.error ?? "");
		}
		await bring(w, "nova");
		await bring(w, "rho");
		await bring(w, "lab");
		const d = await deviceFor(w);
		await pauseOn(w, d, "nova");
		await pauseOn(w, d, "rho");
		const a = await pairedNova(w);
		const page = a.page;
		// (After pairing: the unpaired page pairs with the first in the order.)
		// Lab first: a full runner is passed over, a paused one is not, so
		// with NOVA and the Rho paused the third waits for Lab.
		const first = await adminApi(w, "PUT", "/runners/order", {
			order: ["lab", "nova", "rho"],
		});
		assert.equal(first.status, 200, first.json.error ?? "");
		await toTab(page, "Runners");
		const lab = await runnerDetails(cardFor(page, "lab"));
		await lab.locator("input[name=limit]").fill("2");
		await button(lab.locator("form:has(input[name=limit])"), "Save").click();
		await waitFor(
			() => (w.runners.limits() as Record<string, number>).lab === 2,
			"stored for Lab",
		);
		await page.reload();
		await toTab(page, "Runners");
		const limitOf = (id: string) =>
			cardFor(page, id)
				.locator("input[name=limit]")
				.inputValue({ timeout: 5000 });
		assert.deepEqual(
			[await limitOf("nova"), await limitOf("rho"), await limitOf("lab")],
			["1", "1", "2"],
		);
		const ids = [
			await readyFor(w, "Lab 一"),
			await readyFor(w, "Lab 二"),
			await readyFor(w, "Lab 三"),
		];
		await waitFor(
			() =>
				ids.filter((id) => {
					const t = ticketOf(w, id);
					return t.status === "running" && t.ranOn === "lab";
				}).length === 2,
			"two running on Lab",
		);
		const left = ids.filter((id) => waits(w, id));
		assert.equal(left.length, 1, "the third waits");
		await keeps(() => waits(w, left[0]), "the third still waits");
	});

	test("a ready ticket that ran on Lab waits for Lab while it is offline, NOVA and Rho idle; reassigned to Rho from its detail, Rho starts it [FOX-106 AC5]", async () => {
		const w = await anyWorld();
		await bring(w, "nova");
		await bring(w, "rho");
		const a = await pairedNova(w);
		await pairFromCard(a.page, w, "rho");
		const id = await backOn(w, "lab", "等 Lab");
		await keeps(() => waits(w, id), "waits for Lab, not NOVA or Rho", 1500);
		await openTicket(a.page, id);
		await showsIn(detailSub(a.page), /ran on Lab\b/, "ran on Lab");
		const go = button(ticketDetail(a.page), "Reassign to Rho");
		await go.click({ timeout: 10_000 });
		await runsOn(w, id, "rho");
	});

	test("order NOVA → Lab, NOVA offline 12 minutes: Lab's line in the 工單 tab says standby with NOVA's minutes; past the grace Lab starts a ticket without ranOn [FOX-106 AC6]", async () => {
		const w = await anyWorld({
			seed: [
				["nova", "NOVA"],
				["lab", "Lab"],
			],
			graceMs: OFFLINE_GRACE_MS,
			clock: true,
		});
		await adminApi(w, "PUT", "/runners/order", { order: ["nova", "lab"] });
		await bring(w, "nova");
		await bring(w, "lab");
		const a = await pairedNova(w);
		const page = a.page;
		await takeOff(w, "nova");
		skew += 12 * MIN;
		const id = await readyFor(w, "NOVA 不在");
		await keeps(() => waits(w, id), "Lab waits out NOVA's grace");
		await a.refreshHeaders();
		await page.goto("/admin#/tickets");
		await page.reload();
		await showsIn(
			lineOf(page, "lab"),
			/^Lab: standby \(NOVA offline 12m, takes over at 30m\)/,
			"Lab on standby",
		);
		skew += OFFLINE_GRACE_MS;
		await runsOn(w, id, "lab");
	});

	test("a page paired with NOVA pairs with Lab from its card: New chat lists NOVA, Rho and Lab, a session made on Lab runs on Lab and its list tag says Lab [FOX-106 AC7]", async () => {
		const w = await anyWorld();
		await bring(w, "nova");
		await bring(w, "rho");
		await bring(w, "lab");
		const a = await pairedNova(w);
		const page = a.page;
		await pairFromCard(page, w, "lab");
		await toTab(page, "Chat");
		await chatTab(page).getByRole("button", { name: "+ New chat" }).click();
		const form = chatTab(page).locator("section.pane.new");
		await form.getByRole("heading", { name: "New chat" }).waitFor();
		const sel = form.getByLabel("Runner");
		const opts = await sel
			.locator("option")
			.evaluateAll((os) =>
				os.map((o) => [o.textContent, (o as HTMLOptionElement).value]),
			);
		for (const want of [
			["NOVA", "nova"],
			["Rho", "rho"],
			["Lab", "lab"],
		])
			assert.ok(
				opts.some(([t, v]) => t === want[0] && v === want[1]),
				`option ${want[0]} in ${JSON.stringify(opts)}`,
			);
		await sel.selectOption("lab");
		await form.getByLabel("Prompt").fill("FOX-106 on Lab");
		// Ctrl+Enter, not a click: since FOX-177 the form's Agent field pushes Start under the tab's toast (Rho's unknown-key).
		await form.getByLabel("Prompt").press("Control+Enter");
		const sid = await waitFor(
			async () =>
				(
					await readdir(join(w.paths.lab.stateDir, "sessions")).catch(
						() => [] as string[],
					)
				)[0],
			"a session on Lab",
		);
		assert.deepEqual(
			await readdir(join(w.paths.nova.stateDir, "sessions")).catch(() => []),
			[],
			"nothing on NOVA",
		);
		await showsIn(
			chatTab(page).locator(
				`button.session[data-session="${sid}"] fox-tag.on-runner`,
			),
			/^Lab$/,
			"the list tag says Lab",
			10_000,
		);
	});

	test("Lab's key pinned, Lab comes back with a new key approved as Lab: the page warns about Lab's key and hides its messages until Trust new key [FOX-106 AC8]", async () => {
		const w = await anyWorld();
		await bring(w, "nova");
		await bring(w, "lab");
		const d = await deviceFor(w);
		await deviceSees(d, "lab");
		const a = await pairedNova(w);
		const page = a.page;
		await showsIn(headerStatus(page), /Lab online/, "Lab seen and pinned");
		const oldPub = await pubOf(w, "lab");
		await takeOff(w, "lab");
		const rev = await adminApi(
			w,
			"DELETE",
			`/runners/${encodeURIComponent(oldPub)}`,
		);
		assert.equal(rev.status, 200, rev.json.error ?? "");
		// The same machine with a new key (a fresh config dir).
		const fresh = await prepRunner(w, "lab", "lab-new");
		const r = makeAny(w, "lab", { name: "Lab", paths: fresh });
		await r.start();
		w.live.lab = r;
		const p = await waitFor(
			async () => (await listed(w)).pending.find((x) => x.name === "Lab"),
			"the new key waits",
		);
		const ok = await adminApi(
			w,
			"POST",
			`/runners/${encodeURIComponent(p.pub)}/approve`,
			{ name: "Lab" },
		);
		assert.equal(ok.status, 200, ok.json.error ?? "");
		const newId = await waitFor(
			async () =>
				(await listed(w)).paired.find((x) => x.pub === p.pub && x.online)?.id,
			"the new Lab online",
		);
		await waitFor(
			() => d.keyMismatch(newId),
			"the device sees Lab's key differ",
		);
		await assert.rejects(
			d.request("session.list", {} as never, newId as never, 3000),
			"its messages are not taken",
		);
		const trust = headerStatus(page).getByRole("button", {
			name: "Trust new key",
		});
		await trust.waitFor({ timeout: 10_000 });
		assert.match(await textIn(headerStatus(page)), /Lab/);
		await trust.click();
		await waitFor(async () => (await trust.count()) === 0, "warning gone");
		await showsIn(headerStatus(page), /Lab online/, "Lab back to normal");
		await d.trust(newId);
		assert.equal(d.keyMismatch(newId), false);
	});

	test("a ticket handed in on Lab: 驗收 runs on Lab (squash into its clone, push fox-sync's main, delete the branch) and the ticket is done [FOX-106 AC9]", async () => {
		const w = await anyWorld();
		await bring(w, "nova");
		await bring(w, "lab");
		const d = await deviceFor(w);
		await deviceSees(d, "lab");
		const novaBefore = git(w.clones.nova, "rev-parse", "HEAD");
		const h = await handInOn(w, "lab", "Lab 的工單", "lab.txt", "lab\n");
		await d.accept(ticketOf(w, h.id));
		await waitFor(
			() => ticketOf(w, h.id).status === "done",
			`ticket ${h.id} done`,
			20_000,
		);
		const main = git(w.up, "rev-parse", "main");
		assert.equal(git(w.clones.lab, "rev-parse", "HEAD"), main, "Lab pushed");
		assert.match(
			git(w.up, "log", "-1", "--format=%B", "main"),
			new RegExp(`Fox-Head: ${h.head}`),
		);
		assert.ok(
			!git(w.up, "branch", "--list", h.branch),
			"the hand-in branch deleted",
		);
		assert.equal(git(w.clones.nova, "rev-parse", "HEAD"), novaBefore);
		assert.ok(w.ops.some((o) => o.op === "accept" && o.from === "lab"));
		assert.ok(!w.ops.some((o) => o.op === "accept" && o.from === "nova"));
	});

	test("one new runner with RUNNER_NAME=Lab, another without whose hostname an existing runner has: pending prefilled Lab and <hostname>-2, both approved as runners of their own [FOX-106 AC11]", async () => {
		const host = hostname();
		const w = await anyWorld({
			// The host name is an existing runner's (NOVA's here; the second
			// one keeps clear of it on a machine named Rho).
			seed: [
				["nova", host],
				["rho", host === "Rho" ? "Raspberry" : "Rho"],
			],
			extra: ["lab", "box"],
		});
		await bring(w, "nova");
		await bring(w, "rho");
		const a = await pairedNova(w);
		const page = a.page;
		await toTab(page, "Runners");
		const lab = makeAny(w, "lab", { name: "Lab" });
		const box = makeAny(w, "box");
		await lab.start();
		w.live.lab = lab;
		await box.start();
		w.live.box = box;
		const pend = await waitFor(async () => {
			const l = (await listed(w)).pending;
			return l.length === 2 && l;
		}, "both wait");
		const names = pend.map((p) => p.name).toSorted();
		assert.deepEqual(names, [`${host}-2`, "Lab"].toSorted());
		const rowOf = (code: string) =>
			runnersPane(page).locator("li.runner.pending").filter({ hasText: code });
		const labRow = rowOf(pend.find((p) => p.name === "Lab")?.code ?? "?");
		const boxRow = rowOf(pend.find((p) => p.name !== "Lab")?.code ?? "?");
		await labRow.waitFor({ timeout: 10_000 });
		assert.equal(await labRow.locator("input[name=name]").inputValue(), "Lab");
		assert.equal(
			await boxRow.locator("input[name=name]").inputValue(),
			`${host}-2`,
		);
		assert.equal(
			await labRow.locator("select[name=role]").count(),
			0,
			"no role",
		);
		await button(labRow, "Approve").click();
		await boxRow.locator("input[name=name]").fill("Box");
		await button(boxRow, "Approve").click();
		await waitFor(async () => {
			const p = (await listed(w)).paired;
			return (
				p.length === 4 &&
				p.filter((r) => ["Lab", "Box"].includes(r.name) && r.online).length ===
					2
			);
		}, "Lab and Box approved and online");
		for (const name of ["Box", "Lab"]) {
			const id = await pairedId(w, name);
			assert.ok(id, `${name}'s runner id`);
			await showsIn(cardFor(page, id), /online/, `${name} card`);
		}
		assert.ok(stateOf(w, "nova").online && stateOf(w, "rho").online);
	});

	test("serve reads RUNNER_NAME as the runner's name hint and ignores RUNNER_ROLE with a log line [FOX-106 AC11]", () => {
		const said: string[] = [];
		const env = {
			HUB_URL: "wss://hub.example/runner/ws",
			CF_ACCESS_CLIENT_ID: "id",
			CF_ACCESS_CLIENT_SECRET: "secret",
			FOX_REPOS: join(tmp, "no-repos.json"),
			RUNNER_NAME: "Lab",
			RUNNER_ROLE: "rho",
		};
		const o = serveOptions({
			env,
			home: tmp,
			warn: (m) => said.push(m),
		}) as Record<string, unknown>;
		assert.equal(o.name, "Lab");
		assert.equal("role" in o, false, "no role");
		assert.ok(
			said.some((m) => /RUNNER_ROLE/.test(m)),
			`a note about RUNNER_ROLE: ${JSON.stringify(said)}`,
		);
	});

	test("a ready ticket on Lab, Lab revoked: the detail says ran on Lab (revoked), Lab has no card, and it can be reassigned to an online runner [FOX-106 AC12]", async () => {
		const w = await anyWorld();
		await bring(w, "nova");
		await bring(w, "rho");
		const labPub = await pubOf(w, "lab");
		const a = await pairedNova(w);
		const page = a.page;
		const id = await backOn(w, "lab", "Lab 撤銷了");
		const rev = await adminApi(
			w,
			"DELETE",
			`/runners/${encodeURIComponent(labPub)}`,
		);
		assert.equal(rev.status, 200, rev.json.error ?? "");
		await keeps(() => waits(w, id), "still waits after the revoke");
		assert.equal(ticketOf(w, id).ranOn, "lab", "ranOn kept");
		await toTab(page, "Runners");
		await cardFor(page, "nova").waitFor({ timeout: 5000 });
		assert.equal(await cardFor(page, "lab").count(), 0, "no Lab card");
		await openTicket(page, id);
		await showsIn(detailSub(page), /ran on Lab \(revoked\)/, "Lab (revoked)");
		const toNova = button(ticketDetail(page), "Reassign to NOVA");
		await toNova.waitFor({ timeout: 10_000 });
		assert.equal(await toNova.isDisabled(), false);
		assert.equal(
			await button(ticketDetail(page), "Reassign to Rho").isDisabled(),
			false,
		);
		await toNova.click();
		await runsOn(w, id, "nova");
	});
});
