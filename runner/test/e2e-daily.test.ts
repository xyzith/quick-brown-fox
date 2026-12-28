/**
 * FOX-70 end to end: the daily full test of main. Each test starts its own
 * hub (hub.db file, a hub clock the test moves) with a NOVA and a Rho
 * runner, each with its own home and a clone of one bare canonical copy
 * (`fox-sync`) at the repo list's `work/fox`. The canonical copy's test
 * scripts are fakes that print TAP and note where and at which commit they
 * ran. The browser parts run in headless Chromium.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type DailyRecord,
	generateSigningKey,
	type HubToRunnerFrame,
	type Repo,
	type RunnerId,
	type SigningKey,
	signAuthorization,
} from "@fox/shared";
import type { Page } from "playwright";
import { DailyStore } from "../../hub/src/daily.ts";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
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
import { startHub } from "./fixtures/hub.ts";
import { git, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const REL = "work/fox";
const DAY = 24 * 3600_000;

/** `f` stays true for `ms`. */
async function holds(
	f: () => boolean | Promise<boolean>,
	what: string,
	ms = 1000,
) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(30))
		assert.ok(await f(), what);
}

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "runner.access" },
		"aud-runner",
	),
});

let tmp: string;
const repos: Repo[] = [{ name: "fox", path: REL }];
let deviceKey: SigningKey;
let web: Awaited<ReturnType<typeof webDirs>>;

/** How far the hub's clock is ahead of the real one. */
let skew = 0;
const hubNow = () => Date.now() + skew;

/** HH:MM of a moment, in local time (the hub's). */
const hhmm = (ms: number) => {
	const d = new Date(ms);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

interface World {
	dir: string;
	http: string;
	/** The canonical copy (bare) every clone's fox-sync points at. */
	up: string;
	relay: Relay;
	tickets: TicketStore;
	runners: RunnerStore;
	daily: DailyStore;
	paths: Record<RunnerId, RunnerPaths>;
	homes: Record<RunnerId, string>;
	clones: Record<RunnerId, string>;
	live: Partial<Record<RunnerId, Runner>>;
	/** Where the fake test scripts note each run (cwd and HEAD). */
	marker: string;
	/** Frames the hub sent to runners, apart from the handshake. */
	sent: { to: RunnerId; f: HubToRunnerFrame }[];
	/** Runner ops the hub got, in order. */
	ops: { op: string; from: RunnerId }[];
	stopHub(): Promise<void>;
	close(): Promise<void>;
}
let world: World | undefined;
let n = 0;

/** The fake suites: unit passes with a skip; e2e has a failure (exit 1). */
const testScripts = (marker: string) => ({
	"test-unit": `#!/usr/bin/env bash
echo "unit $(pwd) $(git rev-parse HEAD)" >> ${JSON.stringify(marker)}
echo "TAP version 13"
echo "ok 1 - adds up"
echo "ok 2 - parses"
echo "ok 3 - only on NOVA # SKIP not here"
echo "1..3"
echo "# tests 3"
echo "# pass 2"
echo "# fail 0"
echo "# skipped 1"
`,
	"test-e2e": `#!/usr/bin/env bash
echo "e2e $(pwd) $(git rev-parse HEAD)" >> ${JSON.stringify(marker)}
echo "TAP version 13"
echo "ok 1 - hub starts"
echo "not ok 2 - the page shows the list"
echo "  ---"
echo "  error: 'expected 3 rows'"
echo "  ..."
echo "ok 3 - browser part # SKIP Rho 不跑瀏覽器測試"
echo "1..3"
echo "# tests 3"
echo "# pass 1"
echo "# fail 1"
echo "# skipped 1"
echo "e2e output end"
exit 1
`,
});

async function canonical(dir: string, marker: string) {
	const work = join(dir, "seed");
	await mkdir(join(work, ".fox"), { recursive: true });
	git(work, "init", "-q", "-b", "main");
	await writeFile(join(work, "a.txt"), "a\n");
	for (const [f, body] of Object.entries(testScripts(marker)))
		await writeFile(join(work, ".fox", f), body);
	git(work, "add", ".");
	git(work, "commit", "-qm", "init");
	const up = join(dir, "up.git");
	execFileSync("git", ["clone", "-q", "--bare", work, up]);
	return up;
}

/** A new commit on the canonical copy's main (another ticket's 驗收). */
async function moveMain(w: World, file: string) {
	const work = join(w.dir, `move-${file}`);
	execFileSync("git", ["clone", "-q", w.up, work]);
	await writeFile(join(work, file), `${file}\n`);
	git(work, "add", ".");
	git(work, "commit", "-qm", file);
	git(work, "push", "-q", "origin", "main");
	return git(work, "rev-parse", "HEAD");
}
const upMain = (w: World) => git(w.up, "rev-parse", "main");

async function bootHub(w: World) {
	const runners = new RunnerStore(join(w.dir, "hub.db"));
	const tickets = new TicketStore(join(w.dir, "hub.db"), undefined, repos);
	const daily = new DailyStore(join(w.dir, "hub.db"));
	const hub = await startHub({
		web,
		tickets,
		runners,
		daily,
		repos,
		scheduleMs: 100,
		dailyMs: 100,
		offlineGraceMs: 0,
		now: hubNow,
	});
	const { server } = hub;
	const toRunner = hub.relay.toRunner.bind(hub.relay);
	hub.relay.toRunner = (to, f) => {
		w.sent.push({ to, f });
		return toRunner(to, f);
	};
	const onTicket = hub.relay.onTicket;
	hub.relay.onTicket = (f, from) => {
		w.ops.push({ op: f.op, from });
		return onTicket?.(f, from);
	};
	w.http = hub.http;
	w.relay = hub.relay;
	w.tickets = tickets;
	w.runners = runners;
	w.daily = daily;
	w.stopHub = async () => {
		hub.made.close();
		// Not awaited: a page's /admin/ws would hold close() open.
		(server as import("node:http").Server).closeAllConnections();
		server.close();
		daily.close();
	};
}

async function freshWorld(): Promise<World> {
	const dir = join(tmp, `w${++n}`);
	await mkdir(dir, { recursive: true });
	const marker = join(dir, "ran.log");
	const up = await canonical(dir, marker);
	const paths = {
		nova: { configDir: join(dir, "nova-config"), stateDir: join(dir, "nova") },
		rho: { configDir: join(dir, "rho-config"), stateDir: join(dir, "rho") },
	};
	const homes = { nova: join(dir, "nova-home"), rho: join(dir, "rho-home") };
	const clones = { nova: join(homes.nova, REL), rho: join(homes.rho, REL) };
	const pairing = new RunnerStore(join(dir, "hub.db"));
	for (const role of ["nova", "rho"] as const) {
		const p = paths[role];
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
		pairing.add(
			(await loadOrCreateRunnerKey(p.configDir)).pub,
			role === "rho" ? "Rho" : "NOVA",
			role,
		);
		await mkdir(join(homes[role], "work"), { recursive: true });
		execFileSync("git", ["clone", "-q", "-o", "fox-sync", up, clones[role]]);
	}
	pairing.close();
	const w = {
		dir,
		up,
		paths,
		homes,
		clones,
		live: {},
		marker,
		sent: [],
		ops: [],
		http: "",
	} as unknown as World;
	await bootHub(w);
	w.close = async () => {
		for (const r of Object.values(w.live)) await r?.stop();
		w.live = {};
		await w.stopHub();
	};
	world = w;
	return w;
}

async function upRunner(w: World, role: RunnerId) {
	const r = new Runner({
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
		quotaProbeIdleMs: 3_600_000,
	});
	await r.start();
	w.live[role] = r;
	await waitFor(
		() => w.relay.runnerState(role).autoStart !== undefined,
		`${role} online and reported`,
	);
	return r;
}

/** The admin API as the owner. */
async function api(
	w: World,
	method: string,
	path: string,
	body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
	const res = await fetch(`${w.http}/admin/api${path}`, {
		method,
		headers: {
			...(await ownerHeaders()),
			"X-Fox": "1",
			"Content-Type": "application/json",
		},
		...(body !== undefined && { body: JSON.stringify(body) }),
	});
	return { status: res.status, json: (await res.json()) as never };
}

/**
 * A moment at least a minute ahead on the hub clock, on a minute boundary:
 * the daily time to set before moving the clock past it.
 */
const aheadMinute = () => Math.ceil(hubNow() / 60_000) * 60_000 + 60_000;
/** Moves the hub clock just past `at`. */
const passTo = (at: number) => {
	skew += at - hubNow() + 2000;
};

const dailyFrames = (w: World) => w.sent.filter((s) => s.f.t === "daily");
const marks = async (w: World) =>
	(await readFile(w.marker, "utf8").catch(() => ""))
		.split("\n")
		.filter(Boolean);

/** A made-up record as a runner would send it, `i` minutes after `base`. */
function seedRecord(
	w: World,
	i: number,
	base: number,
	runner: RunnerId = "nova",
	o: Partial<Omit<DailyRecord, "id" | "runner">> = {},
) {
	const part = { pass: 5, fail: 0, skip: 0, ok: true, failed: [], tail: "" };
	return w.daily.add(
		{
			repo: "fox",
			commit: `${String(i).padStart(2, "0")}`.repeat(20),
			at: new Date(base + i * 60_000).toISOString(),
			unit: part,
			e2e: part,
			...o,
		},
		runner,
	);
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-daily-"));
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
	await rm(tmp, { recursive: true, force: true });
});

/** A page on the world's hub, paired with its NOVA runner, on the 每日測試 tab. */
async function dailyPage(w: World): Promise<Page> {
	const a = await openAdmin(w.http, ownerHeaders);
	await pairInPage(a.page, controlSocket(w.paths.nova), "Playwright");
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	await a.page
		.locator("nav.tabs")
		.getByRole("button", { name: "Daily tests" })
		.click();
	await a.page.locator("fox-daily").waitFor({ state: "visible" });
	return a.page;
}

describe("the daily full test of main (FOX-70)", () => {
	test("settings Rho / 03:30 saved through the API stay after a hub restart; a runner that does not exist or a time that is not HH:MM is refused with the reason [FOX-70 AC3]", async () => {
		const w = await freshWorld();
		const none = await api(w, "GET", "/daily");
		assert.equal(none.status, 200);
		assert.equal(none.json.settings, null);
		const ok = await api(w, "PUT", "/daily", { runner: "rho", time: "03:30" });
		assert.equal(ok.status, 200, JSON.stringify(ok.json));
		assert.deepEqual(ok.json.settings, { runner: "rho", time: "03:30" });

		for (const [body, why] of [
			[{ runner: "pc3", time: "03:30" }, /No such runner: pc3/],
			[{ runner: "rho", time: "3:30pm" }, /HH:MM/],
			[{ runner: "rho", time: "25:00" }, /HH:MM/],
			[{ runner: "nova" }, /HH:MM/],
		] as const) {
			const bad = await api(w, "PUT", "/daily", body);
			assert.equal(bad.status, 400, JSON.stringify(body));
			assert.match(String(bad.json.error), why);
		}

		await w.stopHub();
		await bootHub(w);
		const after = await api(w, "GET", "/daily");
		assert.deepEqual(after.json.settings, { runner: "rho", time: "03:30" });
	});

	test("the 每日測試 tab: set Rho and 03:30, 儲存; after a reload it still shows Rho / 03:30; a bad time is refused and the page says why [FOX-70 AC3]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const page = await dailyPage(w);
		const box = page.locator("fox-daily");
		await box.getByText("Not set: it does not run").waitFor();
		await box
			.locator(":scope > fox-form")
			.getByLabel("Runner")
			.selectOption("rho");
		await box.locator(":scope > fox-form").getByLabel("Time").fill("03:30");
		await box
			.locator(":scope > fox-form")
			.getByRole("button", { name: "Save" })
			.click();
		await box.getByText("Daily at 03:30 (hub local time) on Rho").waitFor();
		assert.deepEqual(w.daily.settings(), { runner: "rho", time: "03:30" });

		await page.reload();
		await page.locator("fox-daily").waitFor({ state: "visible" });
		const again = page.locator("fox-daily");
		await again.getByText("Daily at 03:30 (hub local time) on Rho").waitFor();
		assert.equal(
			await again
				.locator(":scope > fox-form")
				.getByLabel("Runner")
				.inputValue(),
			"rho",
		);
		assert.equal(
			await again.locator(":scope > fox-form").getByLabel("Time").inputValue(),
			"03:30",
		);

		// An empty time is refused by the form before anything is sent.
		await again.locator(":scope > fox-form").getByLabel("Time").fill("");
		await again
			.locator(":scope > fox-form")
			.getByRole("button", { name: "Save" })
			.click();
		await again.getByText("Time is required").waitFor();
		assert.deepEqual(w.daily.settings(), { runner: "rho", time: "03:30" });
	});

	test("time T comes: only R (NOVA, full and quota shut) is told; it runs test-unit and test-e2e at fox-sync's main in its own worktree, removes it, and the hub keeps the record; past 30 the oldest goes [FOX-70 AC4]", async () => {
		const w = await freshWorld();
		// NOVA is at its limit (1) with a running ticket, and its quota is shut.
		w.runners.setLimits({ nova: 1, rho: 1 });
		await writeFile(
			join(w.paths.nova.stateDir, "quota.json"),
			JSON.stringify({
				windows: {
					five_hour: {
						utilization: 0.97,
						resetsAt: Date.now() + 3 * 3600_000,
						status: "allowed",
					},
				},
				resumes: [],
				observedAt: Date.now(),
			}),
			{ mode: 0o600 },
		);
		const busy = w.tickets.create(
			{ title: "跑著", repo: "fox", story: "s", acceptance: ["a"] },
			"user",
		).id;
		w.tickets.setStatusByUser(
			busy,
			"ready",
			undefined,
			await signAuthorization(deviceKey, w.tickets.get(busy) as never),
		);
		w.tickets.start(busy, "nova-busy", "nova");
		await upRunner(w, "nova");
		await upRunner(w, "rho");
		assert.equal(w.relay.runnerState("nova").quota?.ok, false);
		// A ticket worktree in NOVA's clone, and the clone itself: untouched.
		const ticketWt = join(w.dir, "ticket-wt");
		git(w.clones.nova, "worktree", "add", "-q", "-b", "fox/t1", ticketWt);
		const x = await moveMain(w, "x.txt");
		const cloneHead = git(w.clones.nova, "rev-parse", "HEAD");
		const worktrees = git(w.clones.nova, "worktree", "list", "--porcelain");
		// 30 records already: the oldest goes when this run's comes.
		const base = hubNow() - 40 * DAY;
		for (let i = 0; i < 30; i++) seedRecord(w, i, base);
		const oldest = w.daily.list().at(-1)?.id;

		const at = aheadMinute();
		const set = await api(w, "PUT", "/daily", {
			runner: "nova",
			time: hhmm(at),
		});
		assert.equal(set.status, 200);
		await holds(() => dailyFrames(w).length === 0, "nothing before T", 500);
		passTo(at);
		const rec = await waitFor(
			() => w.daily.list().find((r) => r.commit === x),
			"the record of X",
			60_000,
		);
		// Only NOVA was told, once.
		assert.deepEqual(
			dailyFrames(w).map((s) => s.to),
			["nova"],
		);
		assert.ok(w.ops.some((o) => o.op === "daily.result" && o.from === "nova"));
		assert.ok(!w.ops.some((o) => o.op === "daily.result" && o.from === "rho"));
		// Ran at X, in a worktree under NOVA's state dir, not the clone.
		const ran = await marks(w);
		assert.equal(ran.length, 2, ran.join("\n"));
		const [unitLine, e2eLine] = ran.map((l) => l.split(" "));
		assert.equal(unitLine[0], "unit");
		assert.equal(e2eLine[0], "e2e");
		for (const [, cwd, head] of [unitLine, e2eLine]) {
			assert.equal(head, x);
			assert.ok(cwd.startsWith(w.paths.nova.stateDir), cwd);
			assert.ok(!existsSync(cwd), `worktree ${cwd} removed`);
		}
		assert.equal(git(w.clones.nova, "rev-parse", "HEAD"), cloneHead);
		assert.equal(git(w.clones.nova, "status", "--porcelain"), "");
		assert.equal(
			git(w.clones.nova, "worktree", "list", "--porcelain"),
			worktrees,
		);
		assert.ok(existsSync(join(ticketWt, "a.txt")));
		// The record.
		assert.equal(rec.runner, "nova");
		assert.equal(rec.repo, "fox");
		assert.ok(Math.abs(Date.parse(rec.at) - hubNow()) < 120_000, rec.at);
		assert.deepEqual(
			{ ...rec.unit, tail: undefined },
			{ pass: 2, fail: 0, skip: 1, ok: true, failed: [], tail: undefined },
		);
		assert.deepEqual(
			{ ...rec.e2e, tail: undefined },
			{
				pass: 1,
				fail: 1,
				skip: 1,
				ok: false,
				failed: ["the page shows the list"],
				tail: undefined,
			},
		);
		assert.match(rec.e2e.tail, /e2e output end/);
		assert.match(rec.unit.tail, /# pass 2/);
		// Kept: 30, the oldest gone, the new one first.
		const list = w.daily.list();
		assert.equal(list.length, 30);
		assert.equal(list[0].commit, x);
		assert.ok(!list.some((r) => r.id === oldest));
		const shown = await api(w, "GET", "/daily");
		assert.equal((shown.json.records as DailyRecord[])[0].commit, x);
		// The ticket never waited on it, and nothing else changed.
		assert.equal(w.tickets.get(busy)?.status, "running");
	});

	test("R offline at T: nothing runs, no record, no other runner; R online later that day changes nothing; the next day's T runs it [FOX-70 AC5]", async () => {
		const w = await freshWorld();
		await upRunner(w, "rho");
		const at = aheadMinute();
		await api(w, "PUT", "/daily", { runner: "nova", time: hhmm(at) });
		passTo(at);
		await holds(
			() => dailyFrames(w).length === 0 && w.daily.list().length === 0,
			"NOVA offline at T: nobody told, no record",
			1500,
		);
		await upRunner(w, "nova");
		passTo(at + 3 * 3600_000);
		await holds(
			() => dailyFrames(w).length === 0 && w.daily.list().length === 0,
			"NOVA online later that day: still nothing",
			1500,
		);
		assert.deepEqual(await marks(w), []);
		passTo(at + DAY);
		const rec = await waitFor(
			() => w.daily.list()[0],
			"the next day's run",
			60_000,
		);
		assert.equal(rec.runner, "nova");
		assert.equal(rec.commit, upMain(w));
		assert.deepEqual(
			dailyFrames(w).map((s) => s.to),
			["nova"],
		);
	});

	test("main still at X, which has a record, at T: no run and no new record; main moving later that day changes nothing until the next day's T [FOX-70 AC5]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const x = upMain(w);
		seedRecord(w, 0, hubNow() - DAY, "nova", { commit: x });
		const at = aheadMinute();
		await api(w, "PUT", "/daily", { runner: "nova", time: hhmm(at) });
		passTo(at);
		await waitFor(() => dailyFrames(w).length === 1, "asked at T");
		await holds(
			async () => w.daily.list().length === 1 && (await marks(w)).length === 0,
			"main unchanged: no test ran, no record",
			2000,
		);
		const y = await moveMain(w, "y.txt");
		passTo(at + 3 * 3600_000);
		await holds(
			async () =>
				dailyFrames(w).length === 1 &&
				w.daily.list().length === 1 &&
				(await marks(w)).length === 0,
			"later that day: still nothing",
			1500,
		);
		passTo(at + DAY);
		const rec = await waitFor(
			() => w.daily.list().find((r) => r.commit === y),
			"the next day's run of the new main",
			60_000,
		);
		assert.equal(rec.runner, "nova");
		assert.equal(w.daily.list().length, 2);
	});

	test("the 每日測試 tab lists the records newest first: date and time, runner, commit (8), unit and e2e passed / failed; the Rho's shows how many were skipped; the failed one names its tests and opens its output tail [FOX-70 AC6]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const base = Date.parse("2026-11-20T03:30:00Z");
		const ok = { pass: 40, fail: 0, skip: 0, ok: true, failed: [], tail: "" };
		seedRecord(w, 0, base, "nova", { commit: "a".repeat(40) });
		seedRecord(w, 1, base + DAY, "rho", {
			commit: "b".repeat(40),
			unit: ok,
			e2e: { pass: 30, fail: 0, skip: 12, ok: true, failed: [], tail: "" },
		});
		seedRecord(w, 2, base + 2 * DAY, "nova", {
			commit: "c".repeat(40),
			unit: ok,
			e2e: {
				pass: 38,
				fail: 2,
				skip: 0,
				ok: false,
				failed: ["the list shows [AC1]", "the toast says why"],
				tail: "not ok 7 - the list shows\nTAIL-END-MARK",
			},
		});
		const page = await dailyPage(w);
		const rows = page.locator("fox-daily .daily-row");
		await waitFor(async () => (await rows.count()) === 3, "three rows");
		const texts = await rows.allInnerTexts();
		// Newest first.
		assert.match(texts[0], /cccccccc/);
		assert.match(texts[1], /bbbbbbbb/);
		assert.match(texts[2], /aaaaaaaa/);
		assert.doesNotMatch(texts[0], /c{9}/);
		// Date and time (local), runner, unit and e2e counts.
		const when = (ms: number) => {
			const d = new Date(ms);
			return `${d.getMonth() + 1}/${d.getDate()} ${hhmm(ms)}`;
		};
		assert.ok(texts[2].includes(when(base)), texts[2]);
		assert.ok(texts[0].includes(when(base + 2 * DAY + 2 * 60_000)), texts[0]);
		assert.match(texts[2], /NOVA/);
		assert.match(texts[1], /Rho/);
		assert.match(texts[2], /unit 5 passed · 0 failed/);
		assert.match(texts[0], /e2e 38 passed · 2 failed/);
		// Skipped: only the Rho's row says so.
		assert.match(texts[1], /12 skipped/);
		assert.doesNotMatch(texts[0], /skipped/);
		assert.doesNotMatch(texts[2], /skipped/);
		// The failed one names its tests; the tail opens on a click.
		assert.match(texts[0], /the list shows \[AC1\]/);
		assert.match(texts[0], /the toast says why/);
		assert.doesNotMatch(texts[1], /Failed tests/);
		const tail = rows.nth(0).getByText("TAIL-END-MARK");
		assert.equal(await tail.isVisible(), false);
		await rows.nth(0).getByText("output (tail)").first().click();
		await tail.waitFor({ state: "visible" });
	});
});
