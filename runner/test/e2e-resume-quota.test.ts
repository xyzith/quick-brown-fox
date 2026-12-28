/**
 * FOX-120 end to end: a 續工 (a ticket that started, whose session reported
 * a blocker, and that the owner answered: blocked → ready with a fresh
 * grant, not handed in since) is not held off by a quota window over its
 * threshold nor by the 5h estimate; the runner limit and a `rejected`
 * window still hold it. And every 「resets at …」 text carries the date
 * when the reset is not today.
 *
 * One hub (hub.db on disk, scheduler re-run every second) with one NOVA
 * runner on fake claude, the DeviceClient and the 工單 tab in Chromium.
 * Quota situations are real rate_limit_events from plain sessions (fake
 * claude's RATE / REJECT lines). The 續工's FOX-73 held place is moved
 * back past its end (blocker.at in hub.db), so the hold's own exemption
 * from the estimate is not what lets it through.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	dateTimeText,
	generateSigningKey,
	HOLD_MS,
	hhmm,
	type QuotaReport,
	type Repo,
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
import { buildWeb, closeBrowser, webDirs } from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import {
	button,
	openTicket,
	pairedPage,
	reloadTickets,
	runnerRows,
	ticketDetail,
} from "./fixtures/tickets-ui.ts";
import { git, sleep, tamperTicket, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

const DAY_S = 86_400;

/** `f` stays true for `ms`. */
async function holds(
	f: () => boolean | Promise<boolean>,
	what: string,
	ms = 2_500,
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
let nova: Runner;
let repo: string;
let repos: Repo[];
let web: Awaited<ReturnType<typeof webDirs>>;

const must = (id: number) => tickets.get(id) as Ticket;
const hubChanged = (id: number) => relay.ticketChanged(id);
const isReady = (id: number) => must(id).status === "ready";
/** NOVA's quota as the hub applies it (the account's gate and windows). */
const hubQuota = (): QuotaReport | undefined => relay.runnerState("nova").quota;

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
	if (Object.keys(o).length)
		tamperTicket(dbPath, id, (t) => Object.assign(t, o));
	return id;
};

/** A ticket that counts as running on NOVA (no session behind it). */
function running(title = "佔位") {
	const id = mk(title, { status: "running", ranOn: "nova" });
	hubChanged(id);
	return id;
}

/** 核准 / 解除卡點: a fresh signed grant; the hub hears of it. */
async function toReady(id: number) {
	tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await device.authorize(must(id)),
	);
	hubChanged(id);
}

/** Running on NOVA, its session made. */
const startedOn = (id: number, ms?: number) =>
	waitFor(
		async () => {
			const t = tickets.get(id);
			const sid =
				t?.status === "running" && t.ranOn === "nova" && t.sessions.at(-1);
			if (!sid) return undefined;
			const out = await readFile(
				join(novaPaths.stateDir, "sessions", sid, "out.jsonl"),
				"utf8",
			).catch(() => "");
			return out ? t : undefined;
		},
		`ticket ${id} running on NOVA`,
		ms,
	);

async function setAutoStart(on: boolean) {
	const ack = await device.command(
		"runner.autostart",
		{ on },
		undefined,
		"nova",
	);
	assert.equal(ack.ok, true, ack.error ?? "");
	await waitFor(
		() => device.runner("nova")?.autoStart === on,
		`NOVA auto-start ${on}`,
	);
}

/**
 * NOVA's claude sees `line` (fake claude's RATE / REJECT) in a plain
 * session; resolves once the hub's view of NOVA's quota passes `seen`.
 */
async function report(line: string, seen: (q: QuotaReport) => boolean) {
	const ack = await device.command("session.create", {
		cwd: repo,
		prompt: line,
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
	await waitFor(() => {
		const q = hubQuota();
		return q !== undefined && seen(q);
	}, `the hub sees ${line}`);
	await waitFor(
		async () => (await device.command("session.close", { sessionId })).ok,
		`close ${sessionId}`,
	);
}

/** Every window low, the gate open. */
const quotaClear = () =>
	report(
		"RATE 0 0 3600 600000",
		(q) =>
			q.ok &&
			q.windows?.five_hour?.utilization === 0 &&
			q.windows?.seven_day?.utilization === 0,
	);

/** seven_day at 95% (threshold 0.9), resetting in `secs`: the gate shut by use, nothing rejected. */
async function sevenDayOver(secs: number) {
	await report(
		`RATE 0.1 0.95 3600 ${secs}`,
		(q) => !q.ok && q.windows?.seven_day?.utilization === 0.95,
	);
	return hubQuota()?.resetsAt as number;
}

/** Only the 5h estimate holds new tickets: 70% used (threshold 0.8), gate open. */
const estimateOnly = () =>
	report(
		"RATE 0.7 0.1 3600 600000",
		(q) => q.ok && q.windows?.five_hour?.utilization === 0.7,
	);

/** five_hour `rejected` by claude, resetting in `secs`. */
async function rejected(secs: number) {
	await report(
		`REJECT ${secs}`,
		(q) => !q.ok && q.windows?.five_hour?.utilization === 1,
	);
	return hubQuota()?.resetsAt as number;
}

/**
 * A 續工 waiting to be answered: started for real on NOVA by the
 * scheduler (auto-start on, quota clear), its session reported a blocker
 * (blocker.by = the session), and that blocker is older than the FOX-73
 * hold. Answer it with `toReady`.
 */
async function blockedAfterStart(title: string) {
	const id = mk(title);
	await toReady(id);
	await startedOn(id);
	const sid = must(id).sessions.at(-1) as string;
	tickets.sessionOp(id, sid, "blocker", {
		where: "AC1",
		need: "請決定要哪一種",
	});
	tamperTicket(dbPath, id, (t) => {
		if (t.blocker)
			t.blocker.at = new Date(Date.now() - HOLD_MS - 60_000).toISOString();
	});
	hubChanged(id);
	assert.equal(must(id).status, "blocked");
	assert.notEqual(must(id).blocker?.by, "runner");
	return { id, sid };
}

/** Signed 開工 from the device (what the page's button sends). */
const start = (id: number, prompt = "Start.") =>
	device.command("session.create", { cwd: repo, prompt, ticket: id });

const adminPage = pairedPage(
	() => http,
	ownerHeaders,
	() => controlSocket(novaPaths),
);
const page = async () => (await adminPage()).page;
const goButton = (p: Page) => button(ticketDetail(p), "Start");
const blockNote = (p: Page) => ticketDetail(p).locator(".start-block");
const novaLine = async (p: Page) => {
	await reloadTickets(p);
	return (await runnerRows(p)).find((r) => !r.rho)?.text ?? "";
};

/** Today in local time, as the page and the hub see it. */
const sameDay = (a: number, b: number) =>
	new Date(a).toDateString() === new Date(b).toDateString();

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-resume-quota-"));
	repo = join(tmp, "nova", "work", "fox");
	await mkdir(repo, { recursive: true });
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.email", "t@example.invalid");
	git(repo, "config", "user.name", "t");
	await writeFile(join(repo, "a.txt"), "a\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "init");
	git(repo, "remote", "add", "fox-sync", repo);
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
	await mkdir(novaPaths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(novaPaths.stateDir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(novaPaths.configDir, "devices.json"),
		JSON.stringify([
			{ kid: deviceKey.kid, pub: deviceKey.pub, name: "phone", pairedAt: "x" },
		]),
		{ mode: 0o600 },
	);
	runners.add(
		(await loadOrCreateRunnerKey(novaPaths.configDir)).pub,
		"NOVA",
		"nova",
	);
	nova = new Runner({
		paths: novaPaths,
		repos,
		home: join(tmp, "nova"),
		hubUrl: `${http.replace(/^http:/, "ws:")}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m) => {
			if (process.env.FOX_E2E_LOG) console.error(`[nova] ${m}`);
		},
		selfCheckIntervalMs: 150,
		quotaRerunMs: 200,
	});
	await nova.start();
	device = await DeviceClient.connect(
		`${http.replace(/^http:/, "ws:")}/admin/ws`,
		await ownerHeaders(),
		deviceKey,
		[{ id: "nova", pub: nova.pub }],
	);
	await waitFor(
		() => device.isOnline("nova") && device.runner("nova")?.autoStart,
		"NOVA online, auto-start on",
	);
	relay.setLimits({ nova: 3 });
	await adminPage();
});

after(async () => {
	await closeBrowser();
	device?.close();
	await nova?.stop();
	made.close();
	server.close();
	if (!process.env.FOX_KEEP) await rm(tmp, { recursive: true, force: true });
	await rm(web.distDir, { recursive: true, force: true });
});

describe("a 續工 is not held off by quota use; reset times carry the date (FOX-120)", () => {
	afterEach(async () => {
		for (const t of tickets.list())
			if (["ready", "running", "blocked"].includes(t.status)) {
				tickets.setStatusByUser(t.id, "cancelled");
				hubChanged(t.id);
			}
		relay.setLimits({ nova: 3 });
		await quotaClear();
		if (device.runner("nova")?.autoStart === false) await setAutoStart(true);
	});

	test("續工 answered while NOVA's gate is shut by seven_day over its threshold (nothing rejected): the scheduler starts it on NOVA in its old session [FOX-120 AC1]", async () => {
		const { id, sid } = await blockedAfterStart("續工（7d 超標）");
		const reset = await sevenDayOver(2 * DAY_S);
		assert.ok(reset > Date.now() + DAY_S, "the gate stays shut for days");
		await toReady(id);
		const t = await startedOn(id, 15_000);
		assert.equal(t.sessions.at(-1), sid, "the same session goes on");
		assert.equal(hubQuota()?.ok, false, "the gate is still shut");
	});

	test("續工, NOVA held off only by the 5h estimate: the detail has 開工 on with no quota note; pressing it starts the ticket in its old session [FOX-120 AC2]", async () => {
		const { id, sid } = await blockedAfterStart("續工（預估）");
		await setAutoStart(false);
		await estimateOnly();
		await toReady(id);
		const p = await page();
		await openTicket(p, id);
		await waitFor(
			async () => !(await goButton(p).isDisabled()),
			"開工 on for the 續工",
			10_000,
		);
		const notes = (await blockNote(p).allTextContents()).join(" ");
		assert.doesNotMatch(notes, /quota/i, "no quota note");
		await goButton(p).click();
		const t = await startedOn(id, 15_000);
		assert.equal(t.sessions.at(-1), sid, "the same session goes on");
	});

	test("續工 while NOVA is at its limit (and seven_day over): not started; the detail says 「NOVA is at its limit (1/1)」 [FOX-120 AC3]", async () => {
		const { id } = await blockedAfterStart("續工（滿了）");
		relay.setLimits({ nova: 1 });
		running("佔位");
		await sevenDayOver(2 * DAY_S);
		await toReady(id);
		await holds(() => isReady(id), "waits for NOVA's place");
		const p = await page();
		await openTicket(p, id);
		await blockNote(p)
			.filter({ hasText: "NOVA is at its limit (1/1)" })
			.waitFor();
		assert.equal(await goButton(p).isDisabled(), true);
	});

	test("續工 while a window is rejected: neither the scheduler nor a signed 開工 starts it, the detail says quota paused with its reset; once it resets the ticket starts by itself [FOX-120 AC4]", async () => {
		const { id, sid } = await blockedAfterStart("續工（rejected）");
		const reset = await rejected(25);
		await toReady(id);
		await holds(() => isReady(id), "the scheduler leaves it", 2_000);
		const refused = await start(id);
		assert.equal(refused.ok, false);
		assert.match(refused.error ?? "", /Quota paused/);
		assert.equal(must(id).status, "ready");
		const p = await page();
		await openTicket(p, id);
		await blockNote(p)
			.filter({ hasText: `Quota paused, resets at ${hhmm(reset)}` })
			.waitFor();
		assert.equal(await goButton(p).isDisabled(), true);
		assert.ok(Date.now() < reset, "checked before the reset");
		const t = await startedOn(id, 120_000);
		assert.ok(Date.now() >= reset - 1_000, "not before the reset");
		assert.equal(t.sessions.at(-1), sid, "the same session goes on");
	});

	test("a never-started ready ticket while seven_day is over its threshold: not started, 開工 off with the quota note, a signed 開工 refused [FOX-120 AC5]", async () => {
		const reset = await sevenDayOver(2 * DAY_S);
		const id = mk("新工單（7d 超標）");
		await toReady(id);
		await holds(() => isReady(id), "the scheduler leaves it");
		await setAutoStart(false);
		const p = await page();
		await openTicket(p, id);
		await blockNote(p).filter({ hasText: "Quota paused, resets at" }).waitFor();
		assert.equal(await goButton(p).isDisabled(), true);
		const refused = await start(id);
		assert.equal(refused.ok, false);
		assert.match(refused.error ?? "", /Start refused: Quota paused/);
		assert.equal(must(id).status, "ready");
		assert.equal(must(id).sessions.length, 0);
		assert.ok(reset > Date.now());
	});

	test("quota paused with the reset later today: the detail, NOVA's line and the hub's refusal say 「resets at HH:MM」 with no date [FOX-120 AC6]", async (t) => {
		const now = Date.now();
		const midnight = new Date(now);
		midnight.setHours(24, 0, 0, 0);
		const left = midnight.getTime() - now;
		if (left < 15 * 60_000) {
			t.skip("too close to midnight for a reset later today");
			return;
		}
		const secs = Math.floor(Math.min(2 * 3600_000, left - 10 * 60_000) / 1000);
		const reset = await sevenDayOver(secs);
		assert.ok(sameDay(reset, Date.now()), "the reset is today");
		await setAutoStart(false);
		const id = mk("今天重置");
		await toReady(id);
		const want = `Quota paused, resets at ${hhmm(reset)}`;
		const noDate = /\d{1,2}\/\d{1,2} \d\d:\d\d/;
		const p = await page();
		await openTicket(p, id);
		await blockNote(p).filter({ hasText: want }).waitFor();
		const note = (await blockNote(p).allTextContents()).join(" ");
		assert.match(note, /resets at \d\d:\d\d(?!\d)/);
		assert.doesNotMatch(note, noDate);
		const line = await novaLine(p);
		assert.ok(line.includes(want), line);
		assert.doesNotMatch(line, noDate);
		const refused = await start(id);
		assert.equal(refused.ok, false);
		assert.ok(
			(refused.error ?? "").includes(`Start refused: ${want}`),
			refused.error ?? "",
		);
		assert.doesNotMatch(refused.error ?? "", noDate);
	});

	test("quota paused with the reset days away (seven_day): the detail's 開工 note, NOVA's 「Quota paused, resets at …」 and the hub's 「Start refused: …」 all carry the date, like 12/10 14:00 [FOX-120 AC7]", async () => {
		const reset = await sevenDayOver(3 * DAY_S);
		assert.ok(!sameDay(reset, Date.now()), "the reset is not today");
		const when = dateTimeText(new Date(reset).toISOString());
		// Late in December the reset falls in the next year: 2027/1/2 08:00.
		assert.match(when, /^(\d{4}\/)?\d{1,2}\/\d{1,2} \d\d:\d\d$/);
		const want = `Quota paused, resets at ${when}`;
		await setAutoStart(false);
		const id = mk("幾天後重置");
		await toReady(id);
		const p = await page();
		await openTicket(p, id);
		await blockNote(p).first().waitFor();
		const note = (await blockNote(p).allTextContents()).join(" ");
		assert.ok(note.includes(want), `detail: ${note}`);
		const line = await novaLine(p);
		assert.ok(line.includes(want), `runner line: ${line}`);
		const refused = await start(id);
		assert.equal(refused.ok, false);
		assert.ok(
			(refused.error ?? "").includes(`Start refused: ${want}`),
			`hub: ${refused.error}`,
		);
		assert.equal(must(id).status, "ready");
	});
});
