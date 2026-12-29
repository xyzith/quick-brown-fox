/**
 * FOX-54 end to end: per-runner limits and the quota estimate. One hub
 * (hub.db on disk, so a "restart" is a fresh store on the same file) with a
 * NOVA and a Rho runner (fake claude), a listed repo with a Rho clone,
 * DeviceClient as the browser for signed commands, and the 工單 / Runner
 * tabs in headless Chromium.
 *
 * Tickets that only need to count as running are written into hub.db as
 * running (no session); `hubChanged` tells the hub, as a real change would.
 * The NOVA runner's quota comes from fake claude's RATE lines in a plain
 * session.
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
import { TicketStore } from "../../hub/src/tickets.ts";
import { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import {
	buildWeb,
	closeBrowser,
	runnerDetails,
	webDirs,
} from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import {
	button,
	openTicket,
	pairedPage,
	reloadTickets,
	runnerRows,
	ticketDetail,
	ticketToast,
} from "./fixtures/tickets-ui.ts";
import { git, sleep, tamperTicket, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

/** `f` stays true for `ms` (the scheduler ticks every 100ms). */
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

/** 核准: the paired device signs a fresh grant; the scheduler may start it at once. */
async function toReady(id: number) {
	tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await device.authorize(must(id)),
	);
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

const usedAuths = async () =>
	readFile(join(novaPaths.stateDir, "used-auths.json"), "utf8").catch(() => "");

/** Both runners unless one is named: a paused one is passed over (FOX-178). */
async function setAutoStart(on: boolean, only?: RunnerId) {
	for (const id of only ? [only] : ["nova", "rho"]) {
		const ack = await device.command("runner.autostart", { on }, undefined, id);
		assert.equal(ack.ok, true, ack.error ?? "");
		await waitFor(
			() => device.runner(id)?.autoStart === on,
			`${id} auto-start ${on}`,
		);
	}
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

/**
 * A runner's card in the Runner tab (its limit box and 儲存, FOX-105; in its
 * Details dialog since FOX-165: open it with runnerDetails to edit them).
 */
const limitsBox = (p: Page, role: RunnerId) =>
	p.locator(`fox-runners article.runner-card[data-runner="${role}"]`);
const limitInput = (p: Page, role: RunnerId) =>
	limitsBox(p, role).locator("input[name=limit]");
async function runnerTab(p: Page) {
	await p
		.locator("nav.tabs")
		.getByRole("button", { name: "Runners", exact: true })
		.click();
	await limitInput(p, "nova").waitFor({ state: "attached" });
}
const limitValues = async (p: Page) => ({
	nova: await limitInput(p, "nova").inputValue(),
	rho: await limitInput(p, "rho").inputValue(),
});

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
		scheduleMs: 100,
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

describe("per-runner limits and the quota estimate (FOX-54)", () => {
	afterEach(() => settle());

	test("limits set through the hub are stored in hub.db and survive a hub restart [FOX-54 AC1]", async () => {
		for (const id of ["nova", "rho"]) {
			const put = await fetch(`${http}/admin/api/runners/${id}/settings`, {
				method: "PUT",
				headers: { ...(await ownerHeaders()), "X-Fox": "1" },
				body: JSON.stringify({ limit: 2 }),
			});
			assert.equal(put.status, 200);
		}
		assert.deepEqual(runners.limits(), { nova: 2, rho: 2 });
		// A restarted hub opens the same file.
		const again = new RunnerStore(dbPath);
		try {
			assert.deepEqual(again.limits(), { nova: 2, rho: 2 });
		} finally {
			again.close();
		}
		// Browsers hear the new limits on the runner frame.
		await waitFor(() => device.limits?.nova === 2, "device sees NOVA 2");
		assert.deepEqual(device.limits, { nova: 2, rho: 2 });
	});

	test("Runner tab: NOVA 2 and Rho 2 saved; reload shows them; another open page shows them without a reload [FOX-54 AC1]", async () => {
		const p = await page();
		await runnerTab(p);
		const other = await p.context().newPage();
		try {
			await other.goto("/admin#/runners");
			await limitInput(other, "nova").waitFor({ state: "attached" });
			assert.deepEqual(await limitValues(other), { nova: "3", rho: "1" });
			await runnerDetails(limitsBox(p, "nova"));
			await limitInput(p, "nova").fill("2");
			await button(limitsBox(p, "nova"), "Save").click();
			await waitFor(() => runners.limits().nova === 2, "NOVA stored");
			await p.keyboard.press("Escape");
			await runnerDetails(limitsBox(p, "rho"));
			await limitInput(p, "rho").fill("2");
			await button(limitsBox(p, "rho"), "Save").click();
			await waitFor(
				() => runners.limits().nova === 2 && runners.limits().rho === 2,
				"stored",
			);
			await waitFor(
				async () =>
					JSON.stringify(await limitValues(other)) ===
					JSON.stringify({ nova: "2", rho: "2" }),
				"the other page shows 2 / 2",
			);
			await p.reload();
			await runnerTab(p);
			assert.deepEqual(await limitValues(p), { nova: "2", rho: "2" });
		} finally {
			await other.close();
		}
	});

	test("out-of-range limits sent to the hub are refused and nothing changes [FOX-54 AC2]", async () => {
		relay.setLimits({ nova: 2, rho: 1 });
		for (const [id, limit] of [
			["nova", 0],
			["nova", 6],
			["rho", 0],
			["rho", 6],
		]) {
			const res = await fetch(`${http}/admin/api/runners/${id}/settings`, {
				method: "PUT",
				headers: { ...(await ownerHeaders()), "X-Fox": "1" },
				body: JSON.stringify({ limit }),
			});
			assert.equal(res.status, 400, `${id} ${limit}`);
			assert.match(((await res.json()) as { error: string }).error, /1–5/);
		}
		assert.deepEqual(runners.limits(), { nova: 2, rho: 1 });
	});

	test("Runner tab: 0 or 6 cannot be saved; 儲存 is off while nothing changed [FOX-54 AC2] (FOX-61)", async () => {
		const p = await page();
		await runnerTab(p);
		const box = await runnerDetails(limitsBox(p, "nova"));
		const save = button(box, "Save");
		assert.equal(await save.isDisabled(), true, "nothing changed");
		const nova = limitInput(p, "nova");
		for (const bad of ["0", "6"]) {
			await nova.fill(bad);
			await save.click();
			await p
				.locator("fox-runners fox-toast .text")
				.filter({ hasText: "from 1 to 5" })
				.waitFor();
			assert.equal(await nova.getAttribute("aria-invalid"), "true", bad);
		}
		await nova.fill("4");
		assert.equal(await nova.getAttribute("aria-invalid"), null);
		assert.equal(await save.isDisabled(), false);
		await nova.fill("3");
		assert.equal(await save.isDisabled(), true);
		assert.deepEqual(runners.limits(), { nova: 3, rho: 1 });
		await p.keyboard.press("Escape");
	});

	test("never set: NOVA 3, Rho 1; with one running on NOVA the next ready one is auto-started there [FOX-54 AC3]", async () => {
		runners.setLimits({ nova: 3, rho: 1 });
		const r = await (
			await fetch(`${http}/admin/api/runners`, {
				headers: await ownerHeaders(),
			})
		).json();
		assert.deepEqual(r.limits, { nova: 3, rho: 1 });
		running("nova");
		const id = mk("第二張");
		await toReady(id);
		await startedOn(id, "nova");
	});

	test("Runner tab shows NOVA 3 and Rho 1 when never set [FOX-54 AC3]", async () => {
		const p = await page();
		await runnerTab(p);
		assert.deepEqual(await limitValues(p), { nova: "3", rho: "1" });
	});

	test("NOVA at its limit 2 (order NOVA → Rho): a ticket that ran nowhere goes to the idle Rho (FOX-106: a full runner is passed over); with the Rho paused it waits, and once one leaves running it goes to NOVA [FOX-54 AC4]", async () => {
		relay.setLimits({ nova: 2, rho: 1 });
		const a = running("nova");
		running("nova");
		const toRho = mk("NOVA 滿了");
		await toReady(toRho);
		await startedOn(toRho, "rho");
		leaves(toRho);
		await setAutoStart(false, "rho");
		try {
			const id = mk("等 NOVA");
			await toReady(id);
			await holds(() => isReady(id), "it waits for NOVA");
			assert.equal(must(id).ranOn, undefined, "not handed to the paused Rho");
			leaves(a);
			await startedOn(id, "nova");
		} finally {
			await setAutoStart(true, "rho");
		}
	});

	test("the Rho at its limit 1: its ranOn=rho ticket waits, NOVA's ranOn=nova ticket starts [FOX-54 AC5]", async () => {
		running("rho");
		const rhoOne = mk("Rho 的", { ranOn: "rho" });
		const novaOne = mk("NOVA 的", { ranOn: "nova" });
		const rhoSessions = await sessionsOf(rhoPaths);
		await toReady(rhoOne);
		await toReady(novaOne);
		await startedOn(novaOne, "nova");
		await holds(() => isReady(rhoOne), "the Rho one waits");
		assert.equal(await sessionsOf(rhoPaths), rhoSessions);
	});

	test("detail: NOVA full → 開工 off with 「NOVA 已達上限（2／2）」 and what runs there; one leaves running → on again without a reload [FOX-54 AC6]", async () => {
		await setAutoStart(false);
		relay.setLimits({ nova: 2, rho: 1 });
		const a = running("nova", "甲工作");
		const b = running("nova", "乙工作");
		// The Rho full too: else the detail picks it (FOX-106: a full runner
		// is passed by for a ticket that ran nowhere).
		running("rho", "丙工作");
		const id = mk("等開工");
		await toReady(id);
		const p = await page();
		await openTicket(p, id);
		await blockNote(p)
			.filter({ hasText: "NOVA is at its limit (2/2)" })
			.waitFor();
		const note = await blockNote(p).first().textContent();
		assert.match(note ?? "", new RegExp(`FOX-${a} 甲工作`));
		assert.match(note ?? "", new RegExp(`FOX-${b} 乙工作`));
		assert.equal(await goButton(p).isDisabled(), true);
		leaves(a);
		await waitFor(async () => !(await goButton(p).isDisabled()), "開工 on");
		// Only the pause is left to say (FOX-178).
		assert.doesNotMatch((await blockNote(p).textContent()) ?? "", /limit/);
	});

	test("detail: NOVA's gate shut by 5h use → 開工 off with 「額度暫停，HH:MM 重置」; past the reset it is on again without a reload [FOX-54 AC7]", async () => {
		await setAutoStart(false);
		const id = mk("額度關");
		await toReady(id);
		await novaUse(0.85, 4);
		const reset = relay.runnerState("nova").quota?.resetsAt as number;
		assert.ok(reset > Date.now());
		const p = await page();
		await openTicket(p, id);
		await blockNote(p)
			.filter({ hasText: `Quota paused, resets at ${hhmm(reset)}` })
			.waitFor();
		assert.equal(await goButton(p).isDisabled(), true);
		await waitFor(
			async () => !(await goButton(p).isDisabled()),
			"開工 on after the reset",
			15_000,
		);
	});

	test("estimate: 5h 35% + 2 running (NOVA and Rho) + this one ≥ 80% → not auto-started; one leaves → it starts on NOVA [FOX-54 AC8]", async () => {
		await novaUse(0.35);
		running("nova");
		const b = running("rho");
		const id = mk("預估");
		await toReady(id);
		await holds(() => isReady(id), "not started (0.95 ≥ 0.8)");
		leaves(b);
		await startedOn(id, "nova");
	});

	test("detail: 「預估額度不足（5h 目前 35%，在跑 2 張）」 and 開工 off; one leaves → on again without a reload [FOX-54 AC8]", async () => {
		await setAutoStart(false);
		await novaUse(0.35);
		running("nova");
		const b = running("rho");
		const id = mk("預估頁");
		await toReady(id);
		const p = await page();
		await openTicket(p, id);
		await blockNote(p)
			.filter({
				hasText:
					"Estimated quota too low (5h at 35%, 2 running still reserve 40%, this ticket needs 20%)",
			})
			.waitFor();
		assert.equal(await goButton(p).isDisabled(), true);
		leaves(b);
		await waitFor(async () => !(await goButton(p).isDisabled()), "開工 on");
	});

	test("signed 開工 while (a) NOVA full, (b) its gate shut by use, (c) the estimate reaches the threshold: refused by the hub each time; no session, still ready, grant unused [FOX-54 AC9]", async () => {
		await setAutoStart(false);
		const id = mk("硬開");
		await toReady(id);
		const authId = must(id).authorization?.id as string;
		const refused = async (why: RegExp) => {
			const sessions = await sessionsOf(novaPaths);
			const ack = await start(id);
			assert.equal(ack.ok, false);
			assert.match(ack.error ?? "", why);
			assert.equal(must(id).status, "ready");
			assert.equal(must(id).sessions.length, 0);
			assert.equal(await sessionsOf(novaPaths), sessions);
			assert.ok(!(await usedAuths()).includes(authId), "grant unused");
		};
		// (a)
		relay.setLimits({ nova: 1, rho: 1 });
		const a = running("nova");
		await refused(/NOVA is at its limit \(1\/1\)/);
		leaves(a);
		relay.setLimits({ nova: 3, rho: 1 });
		// (b)
		await novaUse(0.85);
		await refused(/Quota paused/);
		// (c)
		await novaUse(0.35);
		running("nova");
		const c = running("rho");
		await refused(
			/Estimated quota too low \(5h at 35%, 2 running still reserve 40%, this ticket needs 20%\)/,
		);
		// Still the same grant: once the way is clear it starts on it.
		leaves(c);
		const ack = await start(id);
		assert.equal(ack.ok, true, ack.error ?? "");
		assert.ok((await usedAuths()).includes(authId));
		await startedOn(id, "nova");
	});

	test("the page still showing 開工 on (pushed nothing) when NOVA is full: pressing it shows the hub's refusal; still ready [FOX-54 AC9]", async () => {
		await setAutoStart(false);
		relay.setLimits({ nova: 1, rho: 1 });
		const id = mk("舊頁面");
		await toReady(id);
		const p = await page();
		await openTicket(p, id);
		await waitFor(async () => !(await goButton(p).isDisabled()), "開工 on");
		// Full behind the page's back: no hint is pushed.
		mk("偷偷在跑", { status: "running", ranOn: "nova" });
		const sessions = await sessionsOf(novaPaths);
		await goButton(p).click();
		await ticketToast(p)
			.filter({ hasText: "NOVA is at its limit (1/1)" })
			.waitFor();
		assert.equal(must(id).status, "ready");
		assert.equal(await sessionsOf(novaPaths), sessions);
	});

	test("not full, quota fine or shut only for a resume: signed 開工 starts at once [FOX-54 AC11]", async () => {
		await setAutoStart(false);
		const id = mk("正常開工");
		await toReady(id);
		const ack = await start(id);
		assert.equal(ack.ok, true, ack.error ?? "");
		await startedOn(id, "nova");
		// A gate shut only because a session waits to be resumed at a reset
		// (NOVA's: the Rho must not take it while NOVA restarts).
		const hold = mk("等續行時開工", { ranOn: "nova" });
		await toReady(hold);
		await nova.stop();
		await writeFile(
			join(novaPaths.stateDir, "quota.json"),
			JSON.stringify({
				windows: {},
				resumes: [
					{
						sessionId: "00000000-0000-4000-8000-000000000000",
						ticket: 999,
						authorization: "x",
						at: Date.now() + 3600_000,
					},
				],
			}),
			{ mode: 0o600 },
		);
		nova = makeRunner("nova");
		await nova.start();
		await waitFor(
			() => relay.runnerState("nova").quota?.reason === "resume",
			"NOVA's gate shut for a resume",
		);
		await waitFor(() => device.isOnline("nova"), "browser sees NOVA again");
		const again = await start(hold);
		assert.equal(again.ok, true, again.error ?? "");
		await startedOn(hold, "nova");
		await rm(join(novaPaths.stateDir, "quota.json"), { force: true });
		await nova.stop();
		nova = makeRunner("nova");
		await nova.start();
		await waitFor(
			() => device.isOnline("nova") && relay.runnerState("nova").quota?.ok,
			"NOVA back, gate open",
		);
	});

	test("開工 in the page starts at once with no confirmation [FOX-54 AC11]", async () => {
		await setAutoStart(false);
		const id = mk("按了就開");
		await toReady(id);
		const p = await page();
		const dialogs: string[] = [];
		const onDialog = (d: { message(): string }) => dialogs.push(d.message());
		p.on("dialog", onDialog);
		try {
			await openTicket(p, id);
			await goButton(p).click();
			await startedOn(id, "nova");
			assert.deepEqual(dialogs, []);
		} finally {
			p.off("dialog", onDialog);
		}
	});

	test("工單 tab: NOVA 「執行中 1／3」, Rho 「執行中 1／1」; a status change updates them without a reload [FOX-54 AC12]", async () => {
		const a = running("nova");
		running("rho");
		const p = await page();
		await reloadTickets(p);
		const has = async (nova: string, rho: string) => {
			const rows = await runnerRows(p);
			return (
				rows.some((r) => !r.rho && r.text.includes(nova)) &&
				rows.some((r) => r.rho && r.text.includes(rho))
			);
		};
		await waitFor(() => has("running 1/3", "running 1/1"), "1／3 and 1／1");
		leaves(a);
		await waitFor(
			() => has("running 0/3", "running 1/1"),
			"0／3 after a change",
		);
	});
});
