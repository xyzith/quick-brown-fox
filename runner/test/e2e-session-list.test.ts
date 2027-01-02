/**
 * FOX-16 end to end: 封存 and 全部封存 in the 對話 list, in headless
 * Chromium. Its own hub and NOVA runner with the fake claude and a fresh
 * state dir, so each test sees only its own sessions: live ones are made by
 * a DeviceClient, ended ones are written to the sessions dir directly (a
 * meta.json and an out.jsonl, as a session that ran before). Each test
 * clears the dir after itself.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readdir,
	rm,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type SessionHistory,
	type SessionInfo,
	type SigningKey,
} from "@fox/shared";
import type { Page } from "playwright";
import { loadConfig } from "../../hub/src/config.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, OWNER, ownerHeaders, TEAM } from "./fixtures/access.ts";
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
import { msPick } from "./fixtures/multi-select.ts";
import { namedRepos } from "./fixtures/repos.ts";
import { gitRepo, homeIn, sleep, waitFor } from "./fixtures/util.ts";

const named = namedRepos();
const REPOS = named.repos;

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

let tmp: string;
let repo: string;
let server: TestHub["server"] | undefined;
let made: TestHub["made"] | undefined;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let admin: AdminPage | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let paths: RunnerPaths;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-list-"));
	repo = await gitRepo(join(tmp, "repo"));
	const config = loadConfig({
		OWNER_EMAILS: OWNER,
		ACCESS_TEAM_DOMAIN: TEAM,
		ACCESS_AUD_HUB: "aud-hub",
		ACCESS_AUD_ADMIN: "aud-admin",
		ACCESS_AUD_RUNNER: "aud-runner",
	});
	const store = new RunnerStore(join(tmp, "hub.db"));
	const tickets = new TicketStore(join(tmp, "tickets.db"), undefined, REPOS);
	web = await webDirs();
	const built = buildWeb(web);
	const hub = await startHub({
		config,
		web,
		runners: store,
		tickets,
		repos: REPOS,
		log: () => {},
	});
	server = hub.server;
	made = hub.made;
	const base = hub.base;
	const http = hub.http;

	paths = { configDir: join(tmp, "config"), stateDir: join(tmp, "state") };
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	const deviceKey: SigningKey = await generateSigningKey();
	await writeFile(
		join(paths.configDir, "devices.json"),
		JSON.stringify([
			{ kid: deviceKey.kid, pub: deviceKey.pub, name: "cli", pairedAt: "x" },
		]),
		{ mode: 0o600 },
	);
	const runnerKey = await loadOrCreateRunnerKey(paths.configDir);
	store.add(runnerKey.pub, "NOVA", "nova");
	runner = new Runner({
		home: homeIn(tmp),
		paths,
		hubUrl: `${base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "fox.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		slashProbeTimeoutMs: 1500,
		selfCheckIntervalMs: 60_000,
	});
	await runner.start();
	device = await connectDevice(base, deviceKey, runnerKey.pub);
	await built;
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(http, ownerHeaders);
		await pairInPage(admin.page, controlSocket(paths), "Playwright #16");
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
	} catch {
		// Each test fails on its own (launchBrowser says why).
	}
});

after(() => named.remove());
after(async () => {
	await admin?.context.close();
	await closeBrowser();
	device?.close();
	await runner?.stop();
	made?.close();
	server?.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

const dev = () => device as DeviceClient;
const sessionsDir = () => join(paths.stateDir, "sessions");
const listed = async () =>
	(
		await dev().request<{ sessions: SessionInfo[] }, "session.list">(
			"session.list",
			{},
		)
	).sessions;

/** Every session gone: live ones closed, then the dir emptied; the filter reset. */
afterEach(async () => {
	if (!device) return;
	for (const s of await listed().catch(() => []))
		if (s.running)
			await waitFor(
				async () =>
					(await dev().command("session.close", { sessionId: s.sessionId })).ok,
				`close ${s.sessionId}`,
			);
	for (const id of await readdir(sessionsDir()).catch(() => []))
		await rm(join(sessionsDir(), id), { recursive: true, force: true });
	const page = admin?.page;
	if (!page) return;
	await page.evaluate(() => localStorage.removeItem("fox.sessionFilter"));
	// The list keeps its filter in memory too: a fresh page reads none.
	await page.reload();
	await page.locator("nav.tabs").waitFor({ state: "visible" });
});

/** A browser test: without Chromium it fails with the install command. */
const btest = (name: string, fn: (page: Page) => Promise<void>) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin, "the page paired in before()");
		await fn(admin.page);
		await sleep(100);
		assert.deepEqual(admin.errors, []);
	});

const results = async (sessionId: string) =>
	(
		await dev().request<SessionHistory, "session.history">("session.history", {
			sessionId,
			fromSeq: 0,
		})
	).events.filter((e) => (e.event as { type?: string }).type === "result");

/** A live session (claude stays after its first turn: 等你說話). */
async function live(prompt: string, extra: Record<string, unknown> = {}) {
	const { sessionId } = await dev().request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: repo, prompt, ...extra });
	await waitFor(
		async () => (await results(sessionId)).length > 0,
		"first result",
	);
	return sessionId;
}

/**
 * An ended session written straight to disk: its out.jsonl's mtime, an hour
 * ago, is its last activity.
 */
async function ended(title: string, o: { parent?: string } = {}) {
	const id = randomUUID();
	const dir = join(sessionsDir(), id);
	await mkdir(dir, { recursive: true });
	const at = new Date(Date.now() - 60 * 60_000);
	await writeFile(
		join(dir, "meta.json"),
		JSON.stringify({
			id,
			cwd: repo,
			createdAt: new Date(at.getTime() - 60_000).toISOString(),
			title,
			...(o.parent && { parent: o.parent }),
		}),
	);
	const out = join(dir, "out.jsonl");
	await writeFile(out, `${JSON.stringify({ type: "result", result: "x" })}\n`);
	await utimes(out, at, at);
	return id;
}

const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const list = (page: Page) => chat(page).locator("nav.sessions");
const section = (page: Page, which: "active" | "ended" | "archived") =>
	list(page).locator(`section.session-section[data-section="${which}"]`);
const heading = (page: Page, which: "active" | "ended" | "archived") =>
	section(page, which).locator("h3");
const row = (page: Page, id: string) =>
	list(page).locator(`button.session[data-session="${id}"]`);
const pane = (page: Page) => chat(page).locator("section.pane.chat");
const toast = (page: Page) => chat(page).locator("fox-toast .text");
/** The data-session ids of a section's rows, top to bottom. */
const rowIds = (page: Page, which: "active" | "ended" | "archived") =>
	section(page, which)
		.locator("button.session")
		.evaluateAll((bs) => bs.map((b) => b.getAttribute("data-session")));

/** The 對話 tab, its list loaded afresh (sessions written to disk send no hint). */
async function showList(page: Page) {
	const tab = page
		.locator("nav.tabs")
		.getByRole("link", { name: "Chat", exact: true });
	await tab.click();
	await chat(page).waitFor();
	// The open tab's button reloads it in place.
	await tab.click();
}
async function openSession(page: Page, id: string) {
	await row(page, id).click();
	await pane(page).waitFor();
	await waitFor(
		async () =>
			(await chat(page)
				.locator(`button.session.active[data-session="${id}"]`)
				.count()) === 1,
		"row active",
	);
}

describe("the 對話 list in sections, folded workers, 封存 and filters (FOX-16)", () => {
	btest(
		"an ended session's 封存 asks again, and after 確認封存 it is gone from the list; a live session has no 封存 button [FOX-16 AC3]",
		async (page) => {
			const a = await live("#16 還活著");
			const e = await ended("#16 要封存的");
			await showList(page);
			await openSession(page, a);
			assert.equal(
				await pane(page)
					.getByRole("button", { name: "Archive", exact: true })
					.count(),
				0,
				"no 封存 while claude is there",
			);
			await openSession(page, e);
			await pane(page)
				.getByRole("button", { name: "Archive", exact: true })
				.click();
			const yes = pane(page).getByRole("button", { name: "Confirm archive" });
			await yes.waitFor();
			assert.equal(await row(page, e).count(), 1, "not before the second step");
			// 取消 goes back to the first step.
			await pane(page).getByRole("button", { name: "Cancel" }).click();
			await pane(page)
				.getByRole("button", { name: "Archive", exact: true })
				.waitFor();
			await pane(page)
				.getByRole("button", { name: "Archive", exact: true })
				.click();
			await yes.click();
			await row(page, e).waitFor({ state: "detached" });
			// Still open, with an undo.
			await pane(page).getByRole("button", { name: "Unarchive" }).waitFor();
			assert.equal(
				(await listed()).find((s) => s.sessionId === e)?.archived,
				true,
				"kept on the runner, only hidden",
			);
			await stat(join(sessionsDir(), e, "out.jsonl"));
			await heading(page, "active")
				.filter({ hasText: /^Active \(1\)$/ })
				.waitFor();
			assert.equal(await section(page, "ended").count(), 0);
			// The 已封存 filter finds it again.
			await msPick(list(page).locator("fox-multi-select"), "Archived");
			assert.deepEqual(await rowIds(page, "archived"), [e]);
		},
	);

	btest(
		"全部封存 in 已結束 archives every ended session after a second step; live ones stay [FOX-16 AC3]",
		async (page) => {
			const a = await live("#16 留著");
			const m = await ended("#16 舊管理");
			const w = await ended("#16 舊工人", { parent: m });
			const e = await ended("#16 舊的");
			await showList(page);
			await heading(page, "ended")
				.filter({ hasText: /^Ended \(3\)$/ })
				.waitFor();
			await section(page, "ended")
				.getByRole("button", { name: "Archive all…" })
				.click();
			await section(page, "ended")
				.getByRole("button", { name: "Archive 3" })
				.click();
			await section(page, "ended").waitFor({ state: "detached" });
			assert.deepEqual(await rowIds(page, "active"), [a]);
			const byId = new Map((await listed()).map((s) => [s.sessionId, s]));
			for (const id of [m, w, e]) assert.equal(byId.get(id)?.archived, true);
			assert.notEqual(byId.get(a)?.archived, true);
		},
	);

	btest(
		"封存 of a session whose worktree has uncommitted changes keeps the worktree and says why [FOX-16 AC5]",
		async (page) => {
			const id = await live("#16 髒的 worktree", { worktree: {} });
			const wt = (await listed()).find((s) => s.sessionId === id)?.worktree;
			assert.ok(wt);
			await writeFile(join(wt.path, "dirty.txt"), "not committed\n");
			await waitFor(
				async () =>
					(await dev().command("session.close", { sessionId: id })).ok,
				"closed (its turn may still be ending)",
			);
			await showList(page);
			await openSession(page, id);
			await pane(page)
				.getByRole("button", { name: "Archive", exact: true })
				.click();
			await pane(page).getByRole("button", { name: "Confirm archive" }).click();
			await row(page, id).waitFor({ state: "detached" });
			await toast(page)
				.filter({ hasText: "Worktree kept" })
				.filter({ hasText: "uncommitted changes" })
				.waitFor();
			await stat(join(wt.path, "dirty.txt"));
			assert.equal(
				(await listed()).find((s) => s.sessionId === id)?.worktree?.removed,
				false,
			);
		},
	);
});
