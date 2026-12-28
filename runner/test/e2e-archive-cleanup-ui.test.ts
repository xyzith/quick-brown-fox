/**
 * FOX-108 in headless Chromium: the retention days on a runner's card in the
 * Runner tab (`form.runner-retention`, `input[name=retention]`, Save; in
 * the card's Details dialog since FOX-165), and
 * the 對話 list dropping a session the cleanup deleted without a reload.
 *
 * Its own hub and NOVA runner with the fake claude and a fresh state dir;
 * archived sessions are written to the sessions dir directly. One page,
 * paired in `before`, plus a DeviceClient for commands. Each test clears
 * the sessions dir and puts the retention back to 30.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	rm,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Ack, generateSigningKey, type SigningKey } from "@fox/shared";
import type { Page } from "playwright";
import { RunnerStore } from "../../hub/src/runners.ts";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import {
	type AdminPage,
	buildWeb,
	closeBrowser,
	launchBrowser,
	openAdmin,
	pairInPage,
	runnerDetails,
	webDirs,
} from "./fixtures/browser.ts";
import { connectDevice, startHub, type TestHub } from "./fixtures/hub.ts";
import { msPick } from "./fixtures/multi-select.ts";
import { gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const DAY = 86_400_000;

let tmp: string;
let repo: string;
let hub: TestHub | undefined;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let admin: AdminPage | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let paths: RunnerPaths;
const logs: string[] = [];

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-archive-cleanup-ui-"));
	repo = gitRepo(join(tmp, "repo"));
	const store = new RunnerStore(join(tmp, "hub.db"));
	web = await webDirs();
	const built = buildWeb(web);
	hub = await startHub({ web, runners: store, log: () => {} });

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
		hubUrl: `${hub.base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "fox.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m: string) => {
			logs.push(m);
			if (process.env.FOX_E2E_LOG) console.error(`[nova] ${m}`);
		},
		slashProbeTimeoutMs: 1500,
		selfCheckIntervalMs: 60_000,
	});
	await runner.start();
	device = await connectDevice(hub.base, deviceKey, runnerKey.pub);
	await built;
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(hub.http, ownerHeaders);
		await pairInPage(admin.page, controlSocket(paths), "Playwright #108");
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
	} catch {
		// Each test fails on its own (launchBrowser says why).
	}
});

after(async () => {
	await admin?.context.close();
	await closeBrowser();
	device?.close();
	await runner?.stop();
	hub?.made.close();
	hub?.server.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

const dev = () => device as DeviceClient;
const sessionsDir = () => join(paths.stateDir, "sessions");

/** Signed `runner.retention {days}` (FOX-108) to NOVA; the type is new, hence the cast. */
const retention = (days: number) =>
	(
		dev().command as unknown as (
			type: string,
			body: unknown,
			timeoutMs?: number,
			to?: string,
		) => Promise<Ack>
	).call(dev(), "runner.retention", { days }, 10_000, "nova");

/** Retention back to 30, the sessions dir emptied, the 對話 filter reset. */
afterEach(async () => {
	if (!device) return;
	await retention(30).catch(() => {});
	for (const id of await readdir(sessionsDir()).catch(() => []))
		await rm(join(sessionsDir(), id), { recursive: true, force: true });
	const page = admin?.page;
	if (!page) return;
	await page.evaluate(() => localStorage.removeItem("fox.sessionFilter"));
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

/** A top-level session archived `days` ago (last activity a minute before). */
async function archived(days: number, title: string) {
	const id = randomUUID();
	const dir = join(sessionsDir(), id);
	await mkdir(dir, { recursive: true });
	const at = new Date(Date.now() - days * DAY);
	const last = new Date(at.getTime() - 60_000);
	await writeFile(
		join(dir, "meta.json"),
		JSON.stringify({
			id,
			cwd: repo,
			createdAt: new Date(last.getTime() - 3_600_000).toISOString(),
			title,
			archivedAt: at.toISOString(),
		}),
	);
	const out = join(dir, "out.jsonl");
	await writeFile(out, `${JSON.stringify({ type: "result", result: "x" })}\n`);
	await utimes(out, last, last);
	return id;
}

const tabButton = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true });
const novaCard = (page: Page) =>
	page
		.locator("fox-app main > fox-runners")
		.locator('article.runner-card[data-runner="nova"]');
const retentionForm = (page: Page) =>
	novaCard(page).locator("form.runner-retention");
const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const list = (page: Page) => chat(page).locator("nav.sessions");
const row = (page: Page, id: string) =>
	list(page).locator(`button.session[data-session="${id}"]`);

describe("retention days on the runner card and the list after a cleanup (FOX-108)", () => {
	btest(
		"the NOVA card's retention shows 30; set to 1 and Save: a session archived 2 days ago is deleted at once, one archived 12 hours ago stays, no restart [FOX-108 AC10]",
		async (page) => {
			const old = await archived(2, "FOX-108 兩天前封存");
			const fresh = await archived(0.5, "FOX-108 半天前封存");
			await tabButton(page, "Runners").click();
			await runnerDetails(novaCard(page));
			const box = retentionForm(page).locator("input[name=retention]");
			await box.waitFor({ timeout: 5000 });
			assert.equal(await box.getAttribute("type"), "number");
			await waitFor(
				async () => (await box.inputValue()) === "30",
				"the box shows 30",
				5000,
			);
			assert.ok(existsSync(join(sessionsDir(), old)), "not deleted at 30");
			await box.fill("1");
			await retentionForm(page)
				.getByRole("button", { name: "Save days", exact: true })
				.click();
			await waitFor(
				() => !existsSync(join(sessionsDir(), old)),
				"archived 2 days ago: deleted after Save",
				5000,
			);
			assert.ok(existsSync(join(sessionsDir(), fresh)), "12 hours: kept");
			assert.ok(
				logs.some((m) => m.includes(old)),
				"the runner logged the deletion",
			);
			// The card follows the runner's new value.
			await waitFor(
				async () => (await box.inputValue()) === "1",
				"the box shows 1",
				5000,
			);
			await page.keyboard.press("Escape");
		},
	);

	btest(
		"the 對話 list with the Archived filter shows an expired archived session; a cleanup deletes it and its row goes without a reload, the other archived row stays [FOX-108 AC12]",
		async (page) => {
			const old = await archived(40, "FOX-108 過期的封存");
			const keep = await archived(3, "FOX-108 留著的封存");
			const tab = tabButton(page, "Chat");
			await tab.click();
			await chat(page).waitFor();
			await tab.click();
			await msPick(list(page).locator("fox-multi-select"), "Archived");
			await row(page, old).waitFor();
			await row(page, keep).waitFor();
			// Nothing reloads the page from here on.
			await page.evaluate(() => {
				(window as unknown as { fox108: boolean }).fox108 = true;
			});
			const a = await retention(30);
			assert.equal(a.ok, true, `runner.retention: ${a.error}`);
			await waitFor(
				() => !existsSync(join(sessionsDir(), old)),
				"deleted on disk",
				5000,
			);
			await row(page, old).waitFor({ state: "detached", timeout: 5000 });
			assert.equal(await row(page, keep).count(), 1, "the other row stays");
			assert.equal(
				await page.evaluate(
					() => (window as unknown as { fox108?: boolean }).fox108,
				),
				true,
				"same page, no reload",
			);
		},
	);
});
