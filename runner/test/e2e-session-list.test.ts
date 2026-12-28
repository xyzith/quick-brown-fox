/**
 * FOX-16 end to end: the 對話 list in sections (進行中 / 已結束), ended
 * workers folded under their manager, 封存 and the filters, in headless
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
import {
	msClick,
	msList,
	msMore,
	msOptions,
	msPick,
	msSelected,
	msTags,
} from "./fixtures/multi-select.ts";
import { namedRepos } from "./fixtures/repos.ts";
import { gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const named = namedRepos();
const REPOS = named.repos;

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const OTHER = REPOS.find((r) => r.name === "other-repo")?.path ?? "";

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
	web = await webDirs();
	const built = buildWeb(web);
	const hub = await startHub({
		config,
		web,
		runners: store,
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
 * An ended session written straight to disk: its out.jsonl's mtime is its
 * last activity, `minutesAgo` before now.
 */
async function ended(
	title: string,
	o: {
		cwd?: string;
		parent?: string;
		minutesAgo?: number;
		archived?: boolean;
	} = {},
) {
	const id = randomUUID();
	const dir = join(sessionsDir(), id);
	await mkdir(dir, { recursive: true });
	const at = new Date(Date.now() - (o.minutesAgo ?? 60) * 60_000);
	await writeFile(
		join(dir, "meta.json"),
		JSON.stringify({
			id,
			cwd: o.cwd ?? repo,
			createdAt: new Date(at.getTime() - 60_000).toISOString(),
			title,
			...(o.parent && { parent: o.parent }),
			...(o.archived && { archivedAt: new Date().toISOString() }),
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
		.getByRole("button", { name: "Chat", exact: true });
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
		"with live and ended sessions the list has two sections, 「進行中（N）」 and 「已結束（N）」, newest activity first [FOX-16 AC1]",
		async (page) => {
			const a = await live("#16 進行中的");
			const old = await ended("#16 很久以前", { minutesAgo: 120 });
			const recent = await ended("#16 剛結束", { minutesAgo: 5 });
			await showList(page);
			await heading(page, "active")
				.filter({ hasText: /^Active \(1\)$/ })
				.waitFor();
			await heading(page, "ended")
				.filter({ hasText: /^Ended \(2\)$/ })
				.waitFor();
			assert.deepEqual(await rowIds(page, "active"), [a]);
			assert.deepEqual(
				await rowIds(page, "ended"),
				[recent, old],
				"newest activity first",
			);
			// 進行中 comes before 已結束.
			assert.deepEqual(
				await list(page)
					.locator("section.session-section")
					.evaluateAll((ss) => ss.map((s) => s.getAttribute("data-section"))),
				["active", "ended"],
			);
		},
	);

	btest(
		"a live manager with 3 ended workers sits under 進行中; the workers fold into 「另有 3 個已結束的 worker」, which opens to show them under it [FOX-16 AC2]",
		async (page) => {
			const m = await live("#16 管理", { manager: true });
			const ws = [
				await ended("#16 工人一", { parent: m, minutesAgo: 30 }),
				await ended("#16 工人二", { parent: m, minutesAgo: 20 }),
				await ended("#16 工人三", { parent: m, minutesAgo: 10 }),
			];
			await showList(page);
			await heading(page, "active")
				.filter({ hasText: /^Active \(4\)$/ })
				.waitFor();
			assert.deepEqual(await rowIds(page, "active"), [m]);
			assert.equal(await section(page, "ended").count(), 0, "nothing ended");
			const fold = section(page, "active").locator("button.more-workers");
			assert.equal(await fold.textContent(), "Show 3 ended workers");
			await fold.click();
			assert.deepEqual(
				await rowIds(page, "active"),
				[m, ws[2], ws[1], ws[0]],
				"right under the manager, newest first",
			);
			assert.equal(
				await row(page, ws[0]).evaluate((b) => b.classList.contains("worker")),
				true,
			);
			assert.equal(await fold.textContent(), "Hide 3 ended workers");
			// A list refresh keeps it open.
			await showList(page);
			assert.equal((await rowIds(page, "active")).length, 4);
			await fold.click();
			assert.deepEqual(await rowIds(page, "active"), [m]);
		},
	);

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
		"the repo filter set to other-repo leaves only its sessions, and still does after a reload [FOX-16 AC4]",
		async (page) => {
			const here = await ended("#16 這個 repo 的");
			const other = await ended("#16 other-repo 的", { cwd: OTHER });
			await showList(page);
			await row(page, here).waitFor();
			await list(page).getByLabel("repo").selectOption({
				label: "other-repo",
			});
			await row(page, here).waitFor({ state: "detached" });
			assert.deepEqual(await rowIds(page, "ended"), [other]);
			await page.reload();
			await showList(page);
			await row(page, other).waitFor();
			assert.equal(await row(page, here).count(), 0);
			assert.equal(
				await list(page).getByLabel("repo").inputValue(),
				OTHER,
				"the filter came back from localStorage",
			);
			// The other filters: 類型 and 狀態.
			await list(page).getByLabel("repo").selectOption({ label: "All" });
			await row(page, here).waitFor();
			await list(page).getByLabel("Kind").selectOption({ label: "worker" });
			await row(page, here).waitFor({ state: "detached" });
			await list(page).getByLabel("Kind").selectOption({ label: "Plain" });
			await row(page, here).waitFor();
			await msPick(list(page).locator("fox-multi-select"), "Running");
			await row(page, here).waitFor({ state: "detached" });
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

describe("the 對話 狀態 filter as a multi-select (FOX-52)", () => {
	const stateMs = (page: Page) => list(page).locator("fox-multi-select");
	/** Sections shown, by key, top to bottom. */
	const sectionKeys = (page: Page) =>
		list(page)
			.locator("section.session-section")
			.evaluateAll((ss) => ss.map((x) => x.getAttribute("data-section")));
	/** A session whose turn is still running or waiting: not waited on. */
	async function started(prompt: string, state: "busy" | "waiting") {
		const { sessionId } = await dev().request<
			{ sessionId: string },
			"session.create"
		>("session.create", { cwd: repo, prompt });
		await waitFor(
			async () =>
				(await listed()).find((x) => x.sessionId === sessionId)?.[state],
			`${prompt}: ${state}`,
		);
		return sessionId;
	}
	/** Ends the turn or question of `ids`, so afterEach can close them. */
	const settle = async (...ids: string[]) => {
		for (const sessionId of ids)
			await dev()
				.command("session.interrupt", { sessionId })
				.catch(() => {});
	};
	/** The page with `saved` as the stored 對話 filter (none: removed). */
	async function withSaved(page: Page, saved?: unknown) {
		await page.evaluate(
			(v) =>
				v === undefined
					? localStorage.removeItem("fox.sessionFilter")
					: localStorage.setItem("fox.sessionFilter", v),
			saved === undefined ? undefined : JSON.stringify(saved),
		);
		await page.reload();
		await page.locator("nav.tabs").waitFor({ state: "visible" });
		await showList(page);
		await stateMs(page).waitFor();
	}

	btest(
		"with 執行中, 等你回答 and 已結束 sessions, choosing 執行中 and 等你回答 shows only those; no 全部 or 進行中 option; still so after a reload [FOX-52 AC6] [FOX-57 AC5]",
		async (page) => {
			const busy = await started("SLEEP 60000", "busy");
			const asking = await started("ASK", "waiting");
			try {
				const done = await ended("#52 已結束");
				await withSaved(page);
				await row(page, done).waitFor();
				const m = stateMs(page);
				await msClick(m);
				await msList(m).waitFor();
				assert.deepEqual(await msOptions(m), [
					"Running",
					"Needs answer",
					"Idle",
					"Setting up",
					"Ended",
					"Archived",
				]);
				await msPick(m, "Running", "Needs answer");
				await row(page, done).waitFor({ state: "detached" });
				assert.deepEqual(
					[...(await rowIds(page, "active"))].sort(),
					[busy, asking].sort(),
				);
				assert.deepEqual(await sectionKeys(page), ["active"]);
				await page.reload();
				await page.locator("nav.tabs").waitFor({ state: "visible" });
				await showList(page);
				await row(page, busy).waitFor();
				assert.deepEqual(await msSelected(stateMs(page)), [
					"Running",
					"Needs answer",
				]);
				assert.deepEqual(await msTags(stateMs(page)), [
					"Running",
					"Needs answer",
				]);
				assert.deepEqual(
					[...(await rowIds(page, "active"))].sort(),
					[busy, asking].sort(),
				);
				assert.equal(await row(page, done).count(), 0);
			} finally {
				await settle(busy, asking);
			}
		},
	);

	btest(
		"with nothing chosen the list has every session not archived, in 進行中 and 已結束 [FOX-52 AC7] [FOX-57 AC5]",
		async (page) => {
			const a = await live("#52 等你說話");
			const e = await ended("#52 結束的");
			const gone = await ended("#52 封存的", { archived: true });
			await withSaved(page);
			await row(page, e).waitFor();
			assert.deepEqual(await msSelected(stateMs(page)), []);
			assert.deepEqual(await msTags(stateMs(page)), []);
			assert.deepEqual(await sectionKeys(page), ["active", "ended"]);
			assert.deepEqual(await rowIds(page, "active"), [a]);
			assert.deepEqual(await rowIds(page, "ended"), [e]);
			assert.equal(await row(page, gone).count(), 0);
		},
	);

	btest(
		'an old saved state "live" chooses 執行中, 等你回答, 等你說話, 準備中 and lists like 進行中 did; "archived" chooses 已封存 alone with only the 已封存 section [FOX-52 AC8] [FOX-57 AC5]',
		async (page) => {
			const a = await live("#52 舊的進行中");
			const e = await ended("#52 舊的已結束");
			const gone = await ended("#52 舊的封存", { archived: true });
			await withSaved(page, { repo: "", kind: "", state: "live" });
			await row(page, a).waitFor();
			const m = stateMs(page);
			assert.deepEqual(await msSelected(m), [
				"Running",
				"Needs answer",
				"Idle",
				"Setting up",
			]);
			assert.deepEqual(await msTags(m), ["Running", "Needs answer", "Idle"]);
			assert.equal(await msMore(m), "+1");
			assert.deepEqual(await sectionKeys(page), ["active"]);
			assert.deepEqual(await rowIds(page, "active"), [a]);
			assert.equal(await row(page, e).count(), 0);
			assert.equal(await row(page, gone).count(), 0);

			await withSaved(page, { repo: "", kind: "", state: "archived" });
			await row(page, gone).waitFor();
			assert.deepEqual(await msSelected(stateMs(page)), ["Archived"]);
			assert.deepEqual(await sectionKeys(page), ["archived"]);
			assert.deepEqual(await rowIds(page, "archived"), [gone]);
		},
	);

	btest(
		"with 執行中 and 已結束 chosen, picking 已封存 leaves only 已封存 and the 已封存 section; picking 執行中 then drops 已封存 [FOX-52 AC9] [FOX-57 AC5]",
		async (page) => {
			const e = await ended("#52 結束");
			const gone = await ended("#52 封存", { archived: true });
			await withSaved(page);
			await row(page, e).waitFor();
			const m = stateMs(page);
			await msPick(m, "Running", "Ended");
			assert.deepEqual(await msSelected(m), ["Running", "Ended"]);
			await msPick(m, "Archived");
			assert.deepEqual(await msSelected(m), ["Archived"]);
			await row(page, gone).waitFor();
			assert.deepEqual(await sectionKeys(page), ["archived"]);
			assert.deepEqual(await rowIds(page, "archived"), [gone]);
			await msPick(m, "Running");
			assert.deepEqual(await msSelected(m), ["Running"]);
			await row(page, gone).waitFor({ state: "detached" });
			assert.equal(await row(page, e).count(), 0);
		},
	);
});
