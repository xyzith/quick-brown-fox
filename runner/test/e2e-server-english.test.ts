/**
 * FOX-89 end to end: what the hub, shared code and the runner send to the
 * UI is English: hub errors on refused actions, start blocks, the daily
 * test settings' errors, a runner's environment problems and the system
 * events runner and hub write into tickets; old events stay as they were.
 * One hub (ticket store, daily store, web build), a NOVA runner with the
 * fake claude (auto-start off), a Rho runner whose environment check fails
 * (no claude, a listed repo that is not there), a DeviceClient and one page
 * paired with NOVA. Everything the tests put in is English, so any CJK
 * text they find is the server's own.
 */

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import {
	generateSigningKey,
	type Repo,
	type SigningKey,
	signAuthorization,
	type Ticket,
	type TicketEvent,
} from "@fox/shared";
import type { Page } from "playwright";
import { DailyStore } from "../../hub/src/daily.ts";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { CJK } from "../../hub/test/cjk-strings.ts";
import { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { claudeProblem, repoProblem } from "../src/self-check.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import {
	type AdminPage,
	buildWeb,
	closeBrowser,
	launchBrowser,
	openAdmin,
	pairInPage,
	webDirs,
} from "./fixtures/browser.ts";
import { connectDevice, startHub, type TestHub } from "./fixtures/hub.ts";
import { manualApi } from "./fixtures/manual-steps.ts";
import { FAKE_CLAUDE } from "./fixtures/session-env.ts";
import {
	button,
	runnerRows,
	ticketDetail,
	ticketHead,
	ticketList,
	ticketToast,
} from "./fixtures/tickets-ui.ts";
import { git, gitRepo, waitFor } from "./fixtures/util.ts";

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "fox.access" },
		"aud-runner",
	),
});

let tmp: string;
let repo: string;
let http: string;
let base: string;
let tickets: TicketStore;
let runnerStore: RunnerStore;
let relay: Relay;
let server: TestHub["server"] | undefined;
let made: TestHub["made"] | undefined;
let nova: Runner | undefined;
let rho: Runner | undefined;
let device: DeviceClient | undefined;
let deviceKey: SigningKey;
let admin: (AdminPage & { refreshHeaders(): Promise<void> }) | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;

/** A git repo at `dir` with a `fox-sync` remote (a bare clone), so the runner's self-check is clean. */
async function syncedRepo(dir: string) {
	gitRepo(dir);
	const bare = `${dir}.git`;
	git(tmp, "clone", "-q", "--bare", dir, bare);
	git(dir, "remote", "add", "fox-sync", bare);
	git(dir, "fetch", "-q", "fox-sync");
	return dir;
}

/** Config and state dirs for a runner named `name`, auto-start off, `devices.json` with the test device. */
async function runnerPaths(name: string): Promise<RunnerPaths> {
	const paths = {
		configDir: join(tmp, name, "config"),
		stateDir: join(tmp, name, "state"),
	};
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	await writeFile(
		join(paths.configDir, "devices.json"),
		JSON.stringify([
			{ kid: deviceKey.kid, pub: deviceKey.pub, name: "cli", pairedAt: "x" },
		]),
		{ mode: 0o600 },
	);
	return paths;
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-server-english-"));
	repo = await syncedRepo(join(tmp, "repo"));
	const repos: Repo[] = [{ name: repo, path: repo }];
	runnerStore = new RunnerStore(join(tmp, "hub.db"));
	tickets = new TicketStore(join(tmp, "tickets.db"), undefined, repos);
	web = await webDirs();
	const built = buildWeb(web);
	const hub = await startHub({
		web,
		runners: runnerStore,
		tickets,
		daily: new DailyStore(":memory:"),
		repos,
		log: () => {},
	});
	server = hub.server;
	made = hub.made;
	relay = hub.relay;
	({ http, base } = hub);
	runnerStore.setLimits({ nova: 1, rho: 1 });

	deviceKey = await generateSigningKey();
	const novaPaths = await runnerPaths("nova");
	const novaKey = await loadOrCreateRunnerKey(novaPaths.configDir);
	runnerStore.add(novaKey.pub, "NOVA", "nova");
	nova = new Runner({
		paths: novaPaths,
		hubUrl: `${base}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE_CLAUDE] },
		log: () => {},
		selfCheckIntervalMs: 60_000,
	});
	await nova.start();

	// The Rho: its environment check fails (no claude, a listed repo not there).
	const rhoPaths = await runnerPaths("rho");
	const rhoKey = await loadOrCreateRunnerKey(rhoPaths.configDir);
	runnerStore.add(rhoKey.pub, "Rho", "rho");
	rho = new Runner({
		paths: rhoPaths,
		hubUrl: `${base}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: join(tmp, "nowhere", "claude") },
		repos: [{ name: "gone", path: join(tmp, "gone") }],
		home: tmp,
		log: () => {},
		selfCheckIntervalMs: 60_000,
	});
	await rho.start();

	device = await connectDevice(base, deviceKey, novaKey.pub);
	await built;
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(http, ownerHeaders);
		await pairInPage(admin.page, controlSocket(novaPaths), "Playwright FOX-89");
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
		admin.page.setDefaultTimeout(10_000);
	} catch {
		// Each browser test fails on its own (launchBrowser says why).
	}
});

after(async () => {
	await admin?.context.close();
	await closeBrowser();
	device?.close();
	await rho?.stop();
	await nova?.stop();
	made?.close();
	server?.close();
	if (tmp) await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

/** A browser test: without Chromium it fails with the install command. */
const btest = (name: string, fn: (page: Page) => Promise<void>) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin, "the page paired in before()");
		await admin.refreshHeaders();
		await fn(admin.page);
	});

const dev = () => device as DeviceClient;

/** No CJK in `text`, and (if given) a word one would expect. */
function english(text: string | null | undefined, what: string, word?: RegExp) {
	assert.equal(typeof text, "string", `${what}: a message`);
	assert.ok(text, `${what}: not empty`);
	assert.ok(!CJK.test(text), `${what} is not English: ${text}`);
	if (word) assert.match(text, word, `${what}: ${text}`);
}

/** The owner's JSON API under /admin/api with the Access JWT and X-Fox. */
async function ownerApi(method: string, path: string, body?: unknown) {
	const res = await fetch(`${http}/admin/api${path}`, {
		method,
		headers: {
			...(await ownerHeaders()),
			"X-Fox": "1",
			"Content-Type": "application/json",
		},
		...(body !== undefined && { body: JSON.stringify(body) }),
	});
	const text = await res.text();
	let error: string | undefined;
	try {
		error = (JSON.parse(text) as { error?: string }).error;
	} catch {
		error = text;
	}
	return { status: res.status, error };
}

// ---- tickets ----

/** A draft with an English spec; its id. */
const make = (title: string, dependsOn?: number[]) =>
	tickets.create(
		{
			title,
			repo,
			story: `As the owner I want ${title}.`,
			acceptance: [`Given ${title}, When I look, Then it is there`],
			...(dependsOn && { dependsOn }),
		},
		"user",
	).id;

/** Ticket `n` approved with a grant signed by `key` (default: the paired device's). */
async function approve(n: number, key: SigningKey = deviceKey) {
	const t = tickets.get(n) as Ticket;
	tickets.setStatusByUser(
		n,
		"ready",
		undefined,
		await signAuthorization(key, t),
	);
	relay.ticketChanged(n);
}

/** Ticket `n` running, then handed in on `branch` @ `head`. */
function handIn(n: number, branch: string, head: string) {
	tickets.start(n, `s-${n}`, "nova");
	tickets.sessionOp(n, `s-${n}`, "status", { status: "review", branch, head });
	relay.ticketChanged(n);
}

/** Moves `n` out of the way (cancelled), whatever its status. */
function cancel(n: number) {
	const t = tickets.get(n);
	if (t && t.status !== "done" && t.status !== "cancelled") {
		tickets.setStatusByUser(n, "cancelled");
		relay.ticketChanged(n);
	}
}

/** Opens ticket `n`'s detail (a fresh load). */
async function openDetail(page: Page, n: number) {
	await page.goto(`/admin#/tickets/FOX-${n}`);
	await page.reload();
	await page.locator("nav.tabs").waitFor({ state: "visible" });
	await ticketHead(page, n).waitFor();
}

/** The detail's log (ul.log), as text. */
const logText = async (page: Page) =>
	(await ticketDetail(page).locator("ul.log").textContent()) ?? "";

/** Events on `n` written by `by`. */
const eventsBy = (n: number, by: string): TicketEvent[] =>
	tickets.events(n).filter((e) => e.by === by);

/** `session.create` for ticket `n` (開工) on NOVA: its ack. */
const startOnNova = (n: number) =>
	dev().command(
		"session.create",
		{ cwd: repo, prompt: "Start.", ticket: n },
		30_000,
		"nova",
	);

// ---- AC1: hub errors ----

test("a command to a runner that is offline: the hub's error to the browser is English [FOX-89 AC1]", async () => {
	// A hub of its own with no runner at all.
	const lone = await startHub({
		runners: new RunnerStore(join(tmp, "lone.db")),
		log: () => {},
	});
	const key = await generateSigningKey();
	const d = await DeviceClient.connect(
		`${lone.base}/admin/ws`,
		await ownerHeaders(),
		key,
	);
	try {
		const a = await d.command(
			"session.create",
			{ cwd: repo, prompt: "hello" },
			5_000,
			"nova",
		);
		assert.equal(a.ok, false, "refused");
		english(a.error, "command to an offline NOVA", /offline|no runner/i);
		const t = make("an offline check");
		english(
			await lone.relay.checkGrant("nova", tickets.get(t) as Ticket, {}),
			"signature check on an offline runner",
			/offline/i,
		);
		cancel(t);
	} finally {
		d.close();
		lone.made.close();
		lone.server.close();
	}
});

test("a signature check the runner does not answer in time: the hub's reason is English [FOX-89 AC1]", async () => {
	const t = make("a slow signature check");
	await approve(t);
	try {
		// NOVA is online; no answer can come back within 0 ms.
		const why = await relay.checkGrant("nova", tickets.get(t) as Ticket, {}, 0);
		english(why, "signature check timeout", /NOVA/);
	} finally {
		cancel(t);
	}
});

test("a reassign the hub refuses and a prerequisite that does not exist: the API errors are English [FOX-89 AC1]", async () => {
	const t = make("a refused reassign");
	await approve(t);
	try {
		const r = await ownerApi("POST", `/tickets/${t}/reassign`, {
			authorization: {},
		});
		assert.equal(r.status, 400, r.error ?? "");
		english(r.error, "reassign refused");
		const missing = await ownerApi("POST", `/tickets/${t}/depends`, {
			dependsOn: [9999],
		});
		assert.equal(missing.status, 400, missing.error ?? "");
		english(missing.error, "missing prerequisite", /not found|exist/i);
		assert.match(missing.error ?? "", /FOX-9999/);
		const self = await ownerApi("POST", `/tickets/${t}/depends`, {
			dependsOn: [t],
		});
		assert.equal(self.status, 400, self.error ?? "");
		english(self.error, "a ticket as its own prerequisite");
		const other = make("a loop partner", [t]);
		const loop = await ownerApi("POST", `/tickets/${t}/depends`, {
			dependsOn: [other],
		});
		assert.equal(loop.status, 400, loop.error ?? "");
		english(loop.error, "a prerequisite loop");
		cancel(other);
	} finally {
		cancel(t);
	}
});

btest(
	"the ticket detail's 'Depends on' editor with a ticket that does not exist: the toast shows the hub's error in English [FOX-89 AC1]",
	async (page) => {
		const t = make("a ticket with a bad prerequisite");
		try {
			await openDetail(page, t);
			await ticketDetail(page)
				.locator('input[name="depends"]')
				.fill("FOX-9999");
			await button(ticketDetail(page), "Update").click();
			const toast = ticketToast(page);
			await toast.waitFor({ state: "visible" });
			await waitFor(
				async () => /9999/.test((await toast.textContent()) ?? ""),
				"the toast names the missing ticket",
			);
			english(await toast.textContent(), "the toast", /not found|exist/i);
		} finally {
			cancel(t);
		}
	},
);

// ---- AC2: start blocks ----

btest(
	"a runner at its limit: the detail says why Start is off, and a Start sent anyway is refused by the hub, both in English [FOX-89 AC2]",
	async (page) => {
		const running = make("a ticket running on NOVA");
		await approve(running);
		tickets.start(running, `s-${running}`, "nova");
		relay.ticketChanged(running);
		const waiting = make("a ticket waiting for NOVA");
		await approve(waiting);
		try {
			await openDetail(page, waiting);
			const note = ticketDetail(page).locator(".start-block");
			await note.first().waitFor({ state: "visible" });
			english(
				await note.first().textContent(),
				"the start block",
				/limit|full/i,
			);
			const a = await startOnNova(waiting);
			assert.equal(a.ok, false, "refused");
			english(a.error, "the refused Start", /limit|full/i);
			assert.equal(tickets.get(waiting)?.status, "ready", "nothing spent");
		} finally {
			cancel(waiting);
			cancel(running);
		}
	},
);

test("a Start of a ticket whose prerequisite is not done: the runner's reason is English [FOX-89 AC2]", async () => {
	const first = make("a prerequisite not done yet");
	const next = make("a ticket that waits", [first]);
	await approve(next);
	try {
		const a = await startOnNova(next);
		assert.equal(a.ok, false, "refused");
		english(a.error, "waiting on prerequisites", new RegExp(`FOX-${first}`));
		assert.equal(tickets.get(next)?.status, "ready", "still ready");
	} finally {
		cancel(next);
		cancel(first);
	}
});

// ---- AC3: daily test settings ----

test("daily test settings with a bad runner or time: the hub's 400 is English [FOX-89 AC3]", async () => {
	for (const body of [
		{ runner: "mars", time: "03:00" },
		{ runner: "nova", time: "25:61" },
		{ runner: "nova" },
	]) {
		const r = await ownerApi("PUT", "/daily", body);
		assert.equal(r.status, 400, JSON.stringify(body));
		english(r.error, `PUT /daily ${JSON.stringify(body)}`);
	}
	const time = await ownerApi("PUT", "/daily", { runner: "rho", time: "7pm" });
	english(time.error, "a bad time", /HH:MM/);
});

btest(
	"the Daily tests tab: a bad value reaching the hub shows its error in English in the toast [FOX-89 AC3]",
	async (page) => {
		await page.goto("/admin#/daily");
		await page.reload();
		const daily = page.locator("fox-daily");
		const form = daily.locator(":scope > fox-form");
		await form.locator('input[name="time"]').waitFor({ state: "visible" });
		// The page's own checks pass a good value; the hub gets a bad one.
		await page.route("**/admin/api/daily", (route) =>
			route.request().method() === "PUT"
				? route.continue({
						postData: JSON.stringify({ runner: "nova", time: "25:99" }),
					})
				: route.continue(),
		);
		try {
			await form.locator('select[name="runner"]').selectOption("nova");
			await form.locator('input[name="time"]').fill("03:00");
			await button(form, "Save").click();
			const toast = daily.locator("fox-toast .text");
			await toast.waitFor({ state: "visible" });
			await waitFor(
				async () => /25:99/.test((await toast.textContent()) ?? ""),
				"the toast shows the hub's error",
			);
			english(await toast.textContent(), "the daily toast", /HH:MM/);
		} finally {
			await page.unroute("**/admin/api/daily");
		}
	},
);

// ---- AC4: a runner's environment problems ----

test("the runner's environment check says each problem in English: no claude, claude not executable, not on PATH, repo missing, not a directory, not a git repo, no fox-sync [FOX-89 AC4]", async () => {
	const dir = join(tmp, "env-check");
	await mkdir(dir, { recursive: true });
	const notExec = join(dir, "claude");
	await writeFile(notExec, "#!/bin/sh\n");
	await chmod(notExec, 0o644);
	const file = join(dir, "a-file");
	await writeFile(file, "x");
	const plain = join(dir, "plain");
	await mkdir(plain);
	const noSync = gitRepo(join(dir, "no-sync"));
	const found: [string | undefined, string, RegExp][] = [
		[await claudeProblem(join(dir, "missing")), "missing claude", /claude/i],
		[await claudeProblem(notExec), "claude not executable", /claude/i],
		[
			await claudeProblem("no-such-claude-here", dir),
			"claude not on PATH",
			/PATH/,
		],
		[
			await repoProblem(join(dir, "missing-repo")),
			"repo missing",
			/not found|exist|missing/i,
		],
		[await repoProblem(file), "not a directory", /director/i],
		[await repoProblem(plain), "not a git repo", /git/i],
		[await repoProblem(noSync), "no fox-sync", /fox-sync/],
	];
	for (const [text, what, word] of found) english(text, what, word);
});

btest(
	"a runner whose claude is missing and whose listed repo is not there: its line in the Tickets tab says so in English [FOX-89 AC4]",
	async (page) => {
		await waitFor(
			() =>
				relay.runnerState("rho").env?.claude &&
				relay.runnerState("rho").env?.repos?.gone,
			"the Rho's env problems at the hub",
		);
		await page.goto("/admin#/tickets");
		await page.reload();
		await ticketList(page).waitFor();
		const line = await waitFor(async () => {
			const r = (await runnerRows(page)).find((x) => x.rho);
			return r && /gone/.test(r.text) && /claude/.test(r.text)
				? r.text
				: undefined;
		}, "the Rho's line shows both problems");
		english(line, "the Rho's line", /claude/);
		assert.match(line, /gone/, "names the repo");
	},
);

// ---- AC5: system events ----

btest(
	"a start the runner refuses (a grant no paired device signed): the blocker and the log on the detail are English [FOX-89 AC5]",
	async (page) => {
		const t = make("a ticket with a stranger's grant");
		await approve(t, await generateSigningKey());
		try {
			await startOnNova(t);
			await waitFor(
				() => tickets.get(t)?.status === "blocked",
				"the runner refused it",
			);
			const blocker = tickets.get(t)?.blocker;
			english(blocker?.where, "the blocker's where");
			english(blocker?.need, "the blocker's need");
			for (const e of eventsBy(t, "runner")) english(e.text, `event ${e.kind}`);
			await openDetail(page, t);
			const shown = ticketDetail(page).locator("div.blocker");
			await shown.waitFor({ state: "visible" });
			english(await shown.textContent(), "the blocker on the page");
			english(await logText(page), "the log");
		} finally {
			cancel(t);
		}
	},
);

btest(
	"a failed accept (its branch is gone): the runner's note in the log is English [FOX-89 AC5]",
	async (page) => {
		const t = make("a ticket whose branch is gone");
		await approve(t);
		handIn(t, "fox/gone-branch", "b".repeat(40));
		try {
			await dev().accept(tickets.get(t) as Ticket);
			const failed = await waitFor(
				() => eventsBy(t, "runner").find((e) => e.kind === "progress"),
				"the runner's 驗收 note",
				30_000,
			);
			english(failed.text, "the accept failure", /fail|accept/i);
			await openDetail(page, t);
			english(await logText(page), "the log");
		} finally {
			cancel(t);
		}
	},
);

btest(
	"a successful accept (merged, no deploy script): the runner's notes and the move to done are English [FOX-89 AC5]",
	async (page) => {
		const t = make("a ticket accepted for real");
		await approve(t);
		const branch = `fox/accept-${t}`;
		git(repo, "checkout", "-qb", branch);
		await writeFile(join(repo, `t${t}.txt`), "done\n");
		git(repo, "add", ".");
		git(repo, "commit", "-qm", `FOX-${t} work`);
		const head = git(repo, "rev-parse", "HEAD");
		git(repo, "push", "-q", "fox-sync", branch);
		git(repo, "checkout", "-q", "main");
		handIn(t, branch, head);
		await dev().accept(tickets.get(t) as Ticket);
		await waitFor(
			() => tickets.get(t)?.status === "done",
			"the accept finished",
			60_000,
		);
		for (const e of eventsBy(t, "runner"))
			english(e.text, `runner event ${e.kind}`);
		await openDetail(page, t);
		english(await logText(page), "the log");
	},
);

btest(
	"prerequisite and manual step changes: the hub's events on the detail are English [FOX-89 AC5]",
	async (page) => {
		const first = make("an earlier ticket");
		const t = make("a ticket with steps");
		try {
			await openDetail(page, t);
			await ticketDetail(page)
				.locator('input[name="depends"]')
				.fill(`FOX-${first}`);
			await button(ticketDetail(page), "Update").click();
			await waitFor(
				() => tickets.get(t)?.dependsOn?.includes(first),
				"the prerequisite saved",
			);
			const add = await manualApi(base, "POST", t, "", {
				title: "Set the DNS record",
				note: "In the dashboard.",
				when: "after",
			});
			assert.equal(add.status, 200, add.body.error ?? "");
			assert.equal(
				(await manualApi(base, "POST", t, "/M1", { done: true })).status,
				200,
			);
			assert.equal((await manualApi(base, "DELETE", t, "/M1")).status, 200);
			for (const e of tickets.events(t)) english(e.text, `event ${e.kind}`);
			await openDetail(page, t);
			await waitFor(
				async () => /Set the DNS record/.test(await logText(page)),
				"the log shows the step",
			);
			english(await logText(page), "the log");
		} finally {
			cancel(t);
			cancel(first);
		}
	},
);

btest(
	"an old event in hub.db written in Chinese is shown as it was, not rewritten [FOX-89 AC5]",
	async (page) => {
		const t = make("a ticket with an old event");
		const old = "驗收失敗：找不到分支 fox/old（舊紀錄）";
		const db = new DatabaseSync(join(tmp, "tickets.db"));
		try {
			db.prepare("INSERT INTO events (ticket, doc) VALUES (?, ?)").run(
				t,
				JSON.stringify({
					at: new Date().toISOString(),
					by: "runner",
					kind: "progress",
					text: old,
				}),
			);
		} finally {
			db.close();
		}
		relay.ticketChanged(t);
		await openDetail(page, t);
		await waitFor(
			async () => (await logText(page)).includes(old),
			"the old event shown word for word",
		);
		assert.ok(
			tickets.events(t).some((e) => e.text === old),
			"the stored text is unchanged",
		);
		// And a new event next to it is English.
		const first = make("a prerequisite for the old one");
		const r = await ownerApi("POST", `/tickets/${t}/depends`, {
			dependsOn: [first],
		});
		assert.equal(r.status, 200, r.error ?? "");
		const newer = tickets.events(t).filter((e) => e.text !== old);
		for (const e of newer) english(e.text, `new event ${e.kind}`);
		assert.ok(
			tickets.events(t).some((e) => e.text === old),
			"still unchanged after a new event",
		);
		cancel(t);
		cancel(first);
	},
);
