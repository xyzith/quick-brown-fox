/**
 * FOX-73 end to end: a ticket its session blocks keeps its place on its
 * runner for HOLD_MS (from blocker.at), and 解除卡點 within that time
 * starts it first, on that place. Set up like e2e-capacity (one hub with
 * hub.db on disk, NOVA and Rho runners with fake claude, DeviceClient, the
 * 工單 tab in Chromium), but the scheduler's periodic re-run (FOX-77: the
 * only thing that sees a hold end with no event) is shortened to 1s.
 *
 * A held ticket is a real ticket session that reported a blocker (the
 * hub's sessionOp, as the runner forwards it); a hold about to end is one
 * whose blocker.at is moved back in hub.db.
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
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	HOLD_MS,
	heldUntil,
	hhmm,
	type Repo,
	type RunnerId,
	type SessionHistory,
	type SigningKey,
	type Ticket,
} from "@fox/shared";
import type { Page } from "playwright";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { StartGate } from "../../hub/src/start-gate.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import { buildWeb, closeBrowser, webDirs } from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import {
	button,
	openTicket,
	pairedPage,
	reloadTickets,
	ticketDetail,
	ticketRow,
} from "./fixtures/tickets-ui.ts";
import { git, sleep, tamperTicket, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

/** `f` stays true for `ms`. */
async function holds(
	f: () => boolean | Promise<boolean>,
	what: string,
	ms = 700,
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

let tmp: string;
let dbPath: string;
let http: string;
let server: TestHub["server"];
let made: TestHub["made"];
let relay: Relay;
let tickets: TicketStore;
let runners: RunnerStore;
let deviceKey: SigningKey;
let device: DeviceClient;
let novaPaths: RunnerPaths;
let rhoPaths: RunnerPaths;
let nova: Runner;
let rho: Runner;
let repo: string;
let rhoClone: string;
let repos: Repo[];

function makeRunner(role: RunnerId) {
	return new Runner({
		paths: role === "rho" ? rhoPaths : novaPaths,
		repos,
		home: join(tmp, role),
		hubUrl: `${http.replace(/^http:/, "ws:")}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m) => {
			if (process.env.FOX_E2E_LOG) console.error(`[${role}] ${m}`);
		},
		selfCheckIntervalMs: 150,
	});
}

const must = (id: number) => tickets.get(id) as Ticket;

/** The hub's SQLite written behind its back (a ticket only counted, never run). */
function tamper(id: number, f: (t: Ticket) => void) {
	tamperTicket(dbPath, id, f);
}

/** Tell the hub (browsers, scheduler) that a ticket changed. */
const hubChanged = (id: number) => relay.ticketChanged(id);

const mk = (title: string, o: Partial<Ticket> = {}) => {
	const id = tickets.create(
		{
			title,
			repo: "fox",
			story: `身為擁有者，我想要${title}。`,
			acceptance: ["照做"],
		},
		"user",
	).id;
	if (Object.keys(o).length) tamper(id, (t) => Object.assign(t, o));
	return id;
};

/** A ticket that counts as running on `on` (no session behind it). */
function running(on: RunnerId, title = `在 ${on} 跑`) {
	const id = mk(title, { status: "running", ranOn: on });
	hubChanged(id);
	return id;
}

/** It leaves running (handed in), as far as the hub is concerned. */
function leaves(id: number) {
	tamper(id, (t) => {
		t.status = "review";
	});
	hubChanged(id);
}

/** 核准: the paired device signs a fresh grant; the hub hears of it and may start it. */
async function toReady(id: number) {
	tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await device.authorize(must(id)),
	);
	hubChanged(id);
}

/** Running on `on`, its session made (the hub hears of a start first). */
const startedOn = (id: number, on: RunnerId) =>
	waitFor(async () => {
		const t = tickets.get(id);
		const sid = t?.status === "running" && t.ranOn === on && t.sessions.at(-1);
		if (!sid) return undefined;
		const dir = (on === "rho" ? rhoPaths : novaPaths).stateDir;
		const out = await readFile(
			join(dir, "sessions", sid, "out.jsonl"),
			"utf8",
		).catch(() => "");
		return out && t;
	}, `ticket ${id} running on ${on}`);

const isReady = (id: number) => must(id).status === "ready";

/** Session dirs the runner ever made. */
const sessionsOf = async (p: RunnerPaths) =>
	(await readdir(join(p.stateDir, "sessions")).catch(() => [])).length;

async function setAutoStart(on: boolean, id = "nova") {
	const ack = await device.command("runner.autostart", { on }, undefined, id);
	assert.equal(ack.ok, true, ack.error ?? "");
	await waitFor(
		() => device.runner(id)?.autoStart === on,
		`${id} auto-start ${on}`,
	);
}

/** NOVA's claude reports this 5-hour use (a plain session's fake RATE line). */
async function novaUse(five: number, secs = 3600) {
	const ack = await device.command("session.create", {
		cwd: repo,
		prompt: `RATE ${five} 0.1 ${secs} 600000`,
	});
	assert.equal(ack.ok, true, ack.error ?? "");
	const { sessionId } = ack.result as { sessionId: string };
	await waitFor(
		async () =>
			(
				await device.request<SessionHistory, "session.history">(
					"session.history",
					{ sessionId, fromSeq: 0 },
				)
			).events.some((e) => (e.event as { type: string }).type === "result"),
		"its turn",
	);
	await waitFor(
		() =>
			relay.runnerState("nova").quota?.windows?.five_hour?.utilization === five,
		"the hub has NOVA's 5h use",
	);
	await waitFor(
		async () => (await device.command("session.close", { sessionId })).ok,
		`close ${sessionId}`,
	);
}

/** Signed 開工 from the device (what the page's button sends). */
const start = (id: number, prompt = "Start.") =>
	device.command("session.create", { cwd: repo, prompt, ticket: id });

/** Nothing ready or running is left; limits, quota and auto-start back to normal. */
async function settle() {
	for (const t of tickets.list())
		if (["ready", "running", "blocked"].includes(t.status))
			tickets.setStatusByUser(t.id, "cancelled");
	relay.setLimits({ nova: 3, rho: 1 });
	if (relay.runnerState("nova").quota?.windows?.five_hour?.utilization)
		await novaUse(0);
	if (device.runner("nova")?.autoStart === false) await setAutoStart(true);
}

let web: Awaited<ReturnType<typeof webDirs>>;
const adminPage = pairedPage(
	() => http,
	ownerHeaders,
	() => controlSocket(novaPaths),
);
const page = async () => (await adminPage()).page;

/** The 開工 button and the reason beside it, in the open detail. */
const goButton = (p: Page) => button(ticketDetail(p), "Start");
const blockNote = (p: Page) => ticketDetail(p).locator(".start-block");

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-capacity-"));
	repo = join(tmp, "nova", "work", "fox");
	rhoClone = join(tmp, "rho", "work", "fox");
	await mkdir(repo, { recursive: true });
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.email", "t@example.invalid");
	git(repo, "config", "user.name", "t");
	await writeFile(join(repo, "a.txt"), "a\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "init");
	execFileSync("git", ["clone", "-q", "-o", "fox-sync", repo, rhoClone]);
	// Each runner's self-check wants its clone with fox-sync (FOX-59).
	git(repo, "remote", "add", "fox-sync", repo);
	// One list entry, under each runner's home (tmp/nova, tmp/rho).
	repos = [{ name: "fox", path: "work/fox" }];

	dbPath = join(tmp, "hub.db");
	tickets = new TicketStore(dbPath, undefined, repos);
	runners = new RunnerStore(dbPath);
	web = await webDirs();
	await buildWeb(web);
	const hub = await startHub({
		web,
		tickets,
		runners,
		repos,
		scheduleMs: 1_000,
	});
	server = hub.server;
	made = hub.made;
	relay = hub.relay;
	http = hub.http;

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
	nova = makeRunner("nova");
	await nova.start();
	rho = makeRunner("rho");
	await rho.start();
	device = await DeviceClient.connect(
		`${http.replace(/^http:/, "ws:")}/admin/ws`,
		await ownerHeaders(),
		deviceKey,
		[{ id: "nova", pub: nova.pub }],
	);
	await waitFor(
		() =>
			device.isOnline("nova") &&
			device.runner("rho")?.online &&
			device.runner("nova")?.autoStart,
		"both runners online, NOVA auto-start on",
	);
	// FOX-106: a ticket that ran nowhere passes a full NOVA for the Rho, but
	// not a paused Rho: these tests hold NOVA's places, so the Rho takes no
	// work (but AC11's).
	await setAutoStart(false, "rho");
	await adminPage();
});

after(async () => {
	await closeBrowser();
	device?.close();
	await nova?.stop();
	await rho?.stop();
	made.close();
	server.close();
	if (!process.env.FOX_KEEP) await rm(tmp, { recursive: true, force: true });
	await rm(web.distDir, { recursive: true, force: true });
});

/** The session of ticket `id` reports a blocker (what the runner forwards). */
function block(id: number) {
	const t = must(id);
	const sid = t.sessions.at(-1) as string;
	tickets.sessionOp(id, sid, "blocker", {
		where: "AC1",
		need: "請決定要哪一種",
	});
	hubChanged(id);
	assert.equal(must(id).status, "blocked");
	return sid;
}

/** 解除卡點: back to ready with a fresh grant; the hub hears of it. */
async function unblock(id: number) {
	await toReady(id);
}

function cancel(id: number) {
	tickets.setStatusByUser(id, "cancelled");
	hubChanged(id);
}

/** Its blocker was reported `ago` ms ago (hub.db written behind the hub). */
function blockedAgo(id: number, ago: number) {
	tamper(id, (t) => {
		if (t.blocker) t.blocker.at = new Date(Date.now() - ago).toISOString();
	});
}

/** A ticket started for real on `on` by the scheduler, its session made. */
async function startReal(title: string, on: RunnerId = "nova") {
	const id = mk(title, on === "rho" ? { ranOn: "rho" } : {});
	await toReady(id);
	await startedOn(id, on);
	return id;
}

/** A ready ticket approved now (the scheduler may start it at once). */
async function readyOne(title: string, o: Partial<Ticket> = {}) {
	const id = mk(title, o);
	await toReady(id);
	return id;
}

const holdEnd = (id: number) =>
	Date.parse(must(id).blocker?.at as string) + HOLD_MS;

describe("a blocked ticket keeps its place on its runner for an hour (FOX-73)", () => {
	afterEach(() => settle());

	test("NOVA limit 2, A running blocks; B and C ready: only B starts on NOVA, C waits for A's place [FOX-73 AC1]", async () => {
		relay.setLimits({ nova: 2, rho: 1 });
		const a = await startReal("甲（會卡住）");
		block(a);
		const b = await readyOne("乙");
		const c = await readyOne("丙");
		await startedOn(b, "nova");
		await holds(() => isReady(c), "C waits: A still holds a place");
		assert.equal(must(c).ranOn, undefined, "not handed to the Rho");
	});

	test("A held, NOVA's other place taken, B approved earlier waits; 解除卡點 A → A starts at once on NOVA in the same session, B still waits [FOX-73 AC2]", async () => {
		relay.setLimits({ nova: 2, rho: 1 });
		const a = await startReal("甲（會卡住）");
		const sid = block(a);
		running("nova", "佔位");
		const b = await readyOne("乙（先核准）");
		await holds(() => isReady(b), "B waits: NOVA full with A's hold");
		await unblock(a);
		await startedOn(a, "nova");
		assert.equal(must(a).sessions.at(-1), sid, "the same session goes on");
		await holds(() => isReady(b), "B still waits");
	});

	test("A held, 5h 40% + one running + A's hold = 80%: B is held off by the estimate; 解除卡點 A → A starts anyway [FOX-73 AC3]", async () => {
		relay.setLimits({ nova: 3, rho: 1 });
		const a = await startReal("甲（會卡住）");
		block(a);
		await novaUse(0.4);
		running("rho", "Rho 在跑");
		const b = await readyOne("乙");
		await holds(() => isReady(b), "B: 0.4 + 0.2 × 3 ≥ 0.8");
		await setAutoStart(false);
		const p = await page();
		await openTicket(p, b);
		await blockNote(p)
			.filter({
				hasText:
					"Estimated quota too low (5h at 40%, 2 running still reserve 40%, this ticket needs 20%)",
			})
			.waitFor();
		await setAutoStart(true);
		await unblock(a);
		await startedOn(a, "nova");
		await holds(() => isReady(b), "B still held off");
	});

	test("nobody answers: when blocker.at + 60 min passes the scheduler gives the place to the next ready ticket by itself, and A no longer shows the hold [FOX-73 AC4]", async () => {
		relay.setLimits({ nova: 1, rho: 1 });
		const a = await startReal("甲（沒人回）");
		block(a);
		const b = await readyOne("乙");
		await holds(() => isReady(b), "A holds NOVA's only place", 300);
		// 2s left on A's hold; the hub hears once, while it still holds.
		blockedAgo(a, HOLD_MS - 2_000);
		hubChanged(a);
		const p = await page();
		await reloadTickets(p);
		await ticketRow(p, a).filter({ hasText: "Place held until" }).waitFor();
		await holds(() => isReady(b), "still held", 300);
		// No event from here on: the periodic re-run sees the hold's end.
		await startedOn(b, "nova");
		await waitFor(
			async () =>
				(await ticketRow(p, a).textContent())?.includes("Place held") === false,
			"A's row shows no hold",
		);
	});

	test("A's hold over, B approved earlier waits for NOVA; 解除卡點 A → A queues behind B (new approval time), no jumping [FOX-73 AC5]", async () => {
		relay.setLimits({ nova: 1, rho: 1 });
		const a = await startReal("甲（過期）");
		block(a);
		blockedAgo(a, HOLD_MS + 60_000);
		const x = running("nova", "佔位");
		const b = await readyOne("乙（先核准）");
		await unblock(a);
		await holds(() => isReady(a) && isReady(b), "both wait for NOVA", 300);
		leaves(x);
		await startedOn(b, "nova");
		await holds(() => isReady(a), "A waits behind B");
	});

	test("A held; the owner cancels A → its place is free at once and the next ready ticket starts [FOX-73 AC6]", async () => {
		relay.setLimits({ nova: 1, rho: 1 });
		const a = await startReal("甲（會取消）");
		block(a);
		const b = await readyOne("乙");
		await holds(() => isReady(b), "A holds the place", 300);
		cancel(a);
		await startedOn(b, "nova");
	});

	test("blocked by the runner's refusal of its start grant (blocker by runner, 開工授權): no place is held [FOX-73 AC7]", async () => {
		relay.setLimits({ nova: 1, rho: 1 });
		const a = mk("被拒", { status: "running", ranOn: "nova" });
		tickets.refuse(a, "規格與簽章不符（測試）");
		hubChanged(a);
		assert.equal(must(a).blocker?.by, "runner");
		assert.equal(heldUntil(must(a)), undefined);
		const b = await readyOne("乙");
		await startedOn(b, "nova");
	});

	test("A held; a restarted hub (a fresh store on the same hub.db) still holds it, ending at the same time [FOX-73 AC8]", async () => {
		relay.setLimits({ nova: 1, rho: 1 });
		const a = await startReal("甲（重開）");
		block(a);
		const end = heldUntil(must(a));
		assert.equal(end, holdEnd(a));
		const b = await readyOne("乙");
		const fresh = new TicketStore(dbPath, undefined, repos);
		try {
			assert.equal(heldUntil(fresh.get(a) as Ticket), end);
			const gate = new StartGate({
				tickets: () => fresh.list(),
				runner: (id) => relay.schedulingState(id),
				limits: () => ({ nova: 1, rho: 1 }),
			});
			assert.match(
				gate.refusal(b, "nova") ?? "",
				/NOVA is at its limit \(1\/1\)/,
			);
		} finally {
			fresh.close();
		}
	});

	test("A held and NOVA full by it: another ready ticket's detail has 開工 off with 「NOVA 已達上限」 listing A as 保留中; a signed 開工 is refused by start.check [FOX-73 AC9]", async () => {
		await setAutoStart(false);
		relay.setLimits({ nova: 1, rho: 1 });
		const a = mk("甲（保留）");
		await toReady(a);
		const ack = await start(a);
		assert.equal(ack.ok, true, ack.error ?? "");
		await startedOn(a, "nova");
		block(a);
		// The Rho full too: else the detail picks it (FOX-106: a full runner
		// is passed by for a ticket that ran nowhere).
		running("rho", "Rho 在跑");
		const b = await readyOne("乙");
		const p = await page();
		await openTicket(p, b);
		await blockNote(p)
			.filter({ hasText: "NOVA is at its limit (1/1)" })
			.waitFor();
		const note = (await blockNote(p).first().textContent()) ?? "";
		assert.match(note, new RegExp(`FOX-${a} 甲（保留） \\(held\\)`));
		assert.match(note, /\(held\)/);
		assert.equal(await goButton(p).isDisabled(), true);
		const sessions = await sessionsOf(novaPaths);
		const refused = await start(b);
		assert.equal(refused.ok, false);
		assert.match(refused.error ?? "", /NOVA is at its limit \(1\/1\)/);
		assert.equal(must(b).status, "ready");
		assert.equal(await sessionsOf(novaPaths), sessions);
	});

	test("A held: the list and A's detail say 「保留名額至 HH:MM」 (blocker.at + 60 min, local time) [FOX-73 AC10]", async () => {
		relay.setLimits({ nova: 1, rho: 1 });
		const a = await startReal("甲（顯示）");
		block(a);
		const text = `Place held until ${hhmm(holdEnd(a))}`;
		const p = await page();
		await reloadTickets(p);
		await ticketRow(p, a).filter({ hasText: text }).waitFor();
		await openTicket(p, a);
		await ticketDetail(p).filter({ hasText: text }).waitFor();
	});

	test("Rho limit 1, A blocks on the Rho; B can run only on the Rho: B does not start there while A holds; 解除卡點 A → A starts on the Rho at once [FOX-73 AC11]", async (t) => {
		relay.setLimits({ nova: 3, rho: 1 });
		await setAutoStart(true, "rho");
		t.after(() => setAutoStart(false, "rho"));
		const a = await startReal("甲（Rho）", "rho");
		const sid = block(a);
		const b = await readyOne("乙（只在 Rho）", { ranOn: "rho" });
		await holds(() => isReady(b), "the Rho is held for A");
		await unblock(a);
		await startedOn(a, "rho");
		assert.equal(must(a).sessions.at(-1), sid, "the same session goes on");
		await holds(() => isReady(b), "B still waits");
	});

	test("A in review (blocked and answered earlier) sent back (退回重做): no place held, A queues as before [FOX-73 AC12]", async () => {
		relay.setLimits({ nova: 1, rho: 1 });
		const a = await startReal("甲（交件）");
		block(a);
		await unblock(a);
		await startedOn(a, "nova");
		assert.equal(must(a).blocker, undefined);
		leaves(a);
		const x = running("nova", "佔位");
		const b = await readyOne("乙（先核准）");
		await unblock(a); // review → ready (退回重做)
		assert.equal(heldUntil(must(a)), undefined);
		leaves(x);
		await startedOn(b, "nova");
		await holds(() => isReady(a), "A queues behind B");
	});

	test("A blocks, goes on in its chat and hands in within the hour, then is sent back (退回重做): no place held, A queues as before [FOX-73 AC12]", async () => {
		relay.setLimits({ nova: 1, rho: 1 });
		const a = await startReal("甲（卡住後直接交件）");
		const sid = block(a);
		tickets.sessionOp(a, sid, "status", {
			status: "review",
			branch: "fox/test",
			head: "0".repeat(40),
		});
		hubChanged(a);
		const x = running("nova", "佔位");
		const b = await readyOne("乙（先核准）");
		await unblock(a); // review → ready (退回重做)
		assert.equal(heldUntil(must(a)), undefined);
		leaves(x);
		await startedOn(b, "nova");
		await holds(() => isReady(a), "A queues behind B");
	});
});
