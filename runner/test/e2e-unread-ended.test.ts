/**
 * FOX-93 end to end in headless Chromium: a session whose claude ended
 * (已結束) is not unread: its row does not blink, it is left out of the page
 * title's (N) and of a manager's 「N 未讀」; ending writes no read mark, so
 * once resumed and idle again it is unread as before. One FOX-68 world for
 * the file (fixtures/finish-world.ts) with only NOVA up, the page paired
 * with it, the device setting sessions up and ending them.
 */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { SessionHistory, SessionInfo } from "@fox/shared";
import type { Page } from "playwright";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket } from "../src/paths.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import {
	type AdminPage,
	closeBrowser,
	launchBrowser,
	openAdmin,
	pairInPage,
} from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishDevice,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { autoStart } from "./fixtures/reassign.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

let w: FinishWorld | undefined;
let d: DeviceClient | undefined;
let admin: (AdminPage & { refreshHeaders(): Promise<void> }) | undefined;

before(async () => {
	await finishSetup("fox-e2e-unread-ended-", { web: true });
	w = await finishWorld();
	await finishRunner(w, "nova");
	d = await finishDevice(w);
	await autoStart(w, d, "nova", false);
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(w.http, ownerHeaders);
		await pairInPage(
			admin.page,
			controlSocket(w.paths.nova),
			"Playwright FOX-93",
		);
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
	} catch {
		// Each test fails on its own (launchBrowser says why).
	}
});

after(async () => {
	await admin?.context.close();
	await closeBrowser();
	await finishTeardown();
});

/** A browser test: without Chromium it fails with the install command. */
const btest = (name: string, fn: (page: Page) => Promise<void>) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin, "the page paired in before()");
		await admin.refreshHeaders();
		await fn(admin.page);
		await sleep(100);
		assert.deepEqual(admin.errors, []);
	});

const world = () => w as FinishWorld;
const dev = () => d as DeviceClient;
const READ_KEY = "fox.read";

const history = async (sessionId: string) =>
	(
		await dev().request<SessionHistory, "session.history">("session.history", {
			sessionId,
			fromSeq: 0,
		})
	).events.map((e) => e.event as Record<string, unknown>);
const results = async (id: string) =>
	(await history(id)).filter((e) => e.type === "result");
const info = async (id: string) =>
	(
		await dev().request<{ sessions: SessionInfo[] }, "session.list">(
			"session.list",
			{},
		)
	).sessions.find((s) => s.sessionId === id);
/** A plain session in NOVA's clone, by the device, once its first turn ended. */
async function create(prompt: string) {
	const { sessionId } = await dev().request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: world().clones.nova, prompt });
	await waitFor(async () => (await results(sessionId)).length > 0, "result");
	await waitFor(async () => (await info(sessionId))?.doneAt, "doneAt");
	return sessionId;
}
/** Ends a session's claude; resolves once it is 已結束 (running false). */
async function end(id: string) {
	// Refused until the runner has seen the turn end.
	await waitFor(
		() =>
			dev()
				.request("session.close", { sessionId: id })
				.then(() => true)
				.catch(() => false),
		"closed",
	);
	await waitFor(async () => (await info(id))?.running === false, "ended");
}
const metaPath = (id: string) =>
	join(world().paths.nova.stateDir, "sessions", id, "meta.json");
async function patchMeta(id: string, patch: Record<string, unknown>) {
	const m = JSON.parse(await readFile(metaPath(id), "utf8"));
	await writeFile(metaPath(id), JSON.stringify({ ...m, ...patch }));
}

const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const pane = (page: Page) => chat(page).locator("section.pane.chat");
const row = (page: Page, id: string) =>
	chat(page).locator(`button.session[data-session="${id}"]`);
/** The row's state tag (the runner's comes first). */
const tag = (page: Page, id: string) =>
	row(page, id).locator(".sub > fox-tag").nth(1);
const untilTag = (page: Page, id: string, text: string) =>
	tag(page, id)
		.filter({ hasText: new RegExp(`^${text}$`) })
		.waitFor({ timeout: 10_000 });
/** The row's unread class: "done", "ask" or "" (not unread). */
const unread = (page: Page, id: string) =>
	row(page, id).evaluate((e) =>
		e.classList.contains("unread-ask")
			? "ask"
			: e.classList.contains("unread-done")
				? "done"
				: "",
	);
const untilTitle = (page: Page, want: string) =>
	waitFor(async () => (await page.title()) === want, `title ${want}`);
/** This device's read record of one session (undefined: none). */
const seenOf = (page: Page, id: string) =>
	page.evaluate(
		([k, i]) =>
			(JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>)[
				i
			],
		[READ_KEY, id] as const,
	) as Promise<{ doneAt?: string } | undefined>;

async function toChatTab(page: Page) {
	await page
		.locator("nav.tabs")
		.getByRole("button", { name: "Chat", exact: true })
		.click();
	await chat(page).waitFor();
}
/** Click the session in the list; its pane shows. */
async function openSession(page: Page, id: string) {
	await toChatTab(page);
	await row(page, id).click();
	await waitFor(
		async () =>
			(await chat(page)
				.locator(`button.session.active[data-session="${id}"]`)
				.count()) === 1,
		"row active",
	);
	await pane(page).waitFor();
}
/**
 * As if this device opened the page for the first time, then the list
 * loaded: every session so far counts as seen. Then `here` is selected, so
 * no session made later is the one on screen.
 */
async function freshDevice(page: Page, here: string) {
	// Off the app (same origin), so no list load still in flight writes a record back.
	await page.goto("/admin/api/runners");
	await page.evaluate((k) => localStorage.removeItem(k), READ_KEY);
	await page.goto("/admin#/chat");
	await chat(page).waitFor();
	await waitFor(
		() => page.evaluate((k) => localStorage.getItem(k) !== null, READ_KEY),
		"the read record seeded",
	);
	await openSession(page, here);
	await untilTitle(page, "Quick Brown Fox");
}

describe("ended sessions are not unread (FOX-93)", () => {
	btest(
		"a session whose turn ended unseen and whose claude then ended has no unread-done / unread-ask on its row [FOX-93 AC1]",
		async (page) => {
			const here = await create("FOX-93 AC1 選著的");
			await freshDevice(page, here);
			const id = await create("FOX-93 AC1 跑完就結束");
			await untilTag(page, id, "Idle");
			assert.equal(await unread(page, id), "done", "unread while idle");
			await end(id);
			await untilTag(page, id, "Ended");
			await waitFor(
				async () => (await unread(page, id)) === "",
				"no unread class once ended",
			);
			await sleep(300);
			assert.equal(await unread(page, id), "", "still not unread");
		},
	);

	btest(
		"two unseen sessions, one 等你說話 and one 已結束: the page title is 「(1) Quick Brown Fox」 [FOX-93 AC2]",
		async (page) => {
			const here = await create("FOX-93 AC2 選著的");
			await freshDevice(page, here);
			const idle = await create("FOX-93 AC2 等你說話");
			const done = await create("FOX-93 AC2 已結束");
			await end(done);
			await untilTag(page, idle, "Idle");
			await untilTag(page, done, "Ended");
			await untilTitle(page, "(1) Quick Brown Fox");
			await sleep(300);
			assert.equal(await page.title(), "(1) Quick Brown Fox");
			assert.equal(await unread(page, idle), "done");
		},
	);

	btest(
		"a manager with an unseen ended worker and an unseen 等你說話 worker shows 「1 未讀」 [FOX-93 AC3]",
		async (page) => {
			const mgr = await create("FOX-93 AC3 manager");
			await patchMeta(mgr, { manager: { repoDir: world().clones.nova } });
			await freshDevice(page, mgr);
			const gone = await create("FOX-93 AC3 結束的 worker");
			const idle = await create("FOX-93 AC3 等你說話的 worker");
			await end(gone);
			// Plain sessions given the manager as parent on disk, once nothing
			// else writes their meta.
			for (const id of [gone, idle]) await patchMeta(id, { parent: mgr });
			await page.reload();
			await chat(page).waitFor();
			const summary = row(page, mgr).locator(".summary");
			await summary.waitFor({ timeout: 10_000 });
			await waitFor(
				async () => /^1 unread$/.test((await summary.textContent()) ?? ""),
				"「1 未讀」",
			).catch(async () =>
				assert.fail(`summary is 「${await summary.textContent()}」`),
			);
		},
	);

	btest(
		"an ended session not seen, resumed and idle after a new turn, is unread-done and counted in the title [FOX-93 AC4]",
		async (page) => {
			const here = await create("FOX-93 AC4 選著的");
			await freshDevice(page, here);
			const id = await create("FOX-93 AC4 沒看過就結束");
			const firstDone = (await info(id))?.doneAt;
			assert.ok(firstDone, "doneAt of the unseen turn");
			await untilTag(page, id, "Idle");
			assert.equal(await unread(page, id), "done", "unseen before ending");
			const seenBefore = await seenOf(page, id);
			await end(id);
			await untilTag(page, id, "Ended");
			await sleep(500);
			// Ending wrote no read mark: the unseen turn is still unseen.
			assert.deepEqual(await seenOf(page, id), seenBefore, "record unchanged");
			assert.ok(
				((await seenOf(page, id))?.doneAt ?? "") < firstDone,
				"the ended turn is not marked read",
			);
			const n = (await results(id)).length;
			await waitFor(
				async () =>
					(
						await dev().command("session.send", {
							sessionId: id,
							text: "FOX-93 AC4 恢復",
						})
					).ok,
				"resumed",
			);
			await waitFor(async () => (await results(id)).length > n, "new result");
			await waitFor(async () => {
				const s = await info(id);
				return s?.running === true && !s.busy;
			}, "idle again");
			await untilTag(page, id, "Idle");
			await waitFor(
				async () => (await unread(page, id)) === "done",
				"unread-done once idle again",
			);
			await untilTitle(page, "(1) Quick Brown Fox");
			assert.ok(
				((await seenOf(page, id))?.doneAt ?? "") < firstDone,
				"still not marked read",
			);
		},
	);
});
