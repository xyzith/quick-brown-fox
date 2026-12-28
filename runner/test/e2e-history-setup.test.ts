/**
 * FOX-99 end to end: session.history while a worktree session's
 * `.fox/worktree-setup` still runs (no out.jsonl yet). One hub with the
 * web build, a NOVA runner with the fake claude (auto-start off), a
 * DeviceClient that signs session.create and reads histories, and a page
 * in headless Chromium (fixtures/browser.ts) paired with the runner.
 * The repo's setup script waits until the test drops a gate file named
 * after the worktree (= the session id), so a test decides when it ends.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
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
import { connectDevice, startHub } from "./fixtures/hub.ts";
import { gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

let tmp: string;
let gates: string;
let repo: string;
let server: Awaited<ReturnType<typeof startHub>>["server"] | undefined;
let made: Awaited<ReturnType<typeof startHub>>["made"] | undefined;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let admin: AdminPage | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let paths: RunnerPaths;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-history-setup-"));
	gates = join(tmp, "gates");
	await mkdir(gates, { recursive: true });
	// Waits (at most 60 s) for gates/<worktree dir name>, i.e. the session id.
	repo = gitRepo(join(tmp, "gated"), {
		".fox/worktree-setup": `gate=${JSON.stringify(gates)}/$(basename "$PWD")\nfor i in $(seq 600); do [ -e "$gate" ] && break; sleep 0.1; done\n`,
	});
	const repos: Repo[] = [{ name: "gated", path: repo }];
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
		repos,
		log: () => {},
	});
	server = hub.server;
	made = hub.made;

	paths = { configDir: join(tmp, "config"), stateDir: join(tmp, "state") };
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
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
		log: () => {},
		slashProbeTimeoutMs: 1500,
		selfCheckIntervalMs: 60_000,
	});
	await runner.start();
	device = await connectDevice(hub.base, deviceKey, runnerKey.pub);
	await built;
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(hub.http, ownerHeaders);
		await pairInPage(admin.page, controlSocket(paths), "Playwright FOX-99");
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
	} catch {
		// Each test fails on its own (launchBrowser says why).
	}
});

after(async () => {
	// Let any setup still waiting end, so the runner stops cleanly.
	if (gates)
		for (const id of opened)
			await writeFile(join(gates, id), "").catch(() => {});
	await admin?.context.close();
	await closeBrowser();
	device?.close();
	await runner?.stop();
	made?.close();
	server?.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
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

const dev = () => device as DeviceClient;
const opened: string[] = [];
const historyOf = (sessionId: string, fromSeq = 0) =>
	dev().request<SessionHistory, "session.history">("session.history", {
		sessionId,
		fromSeq,
	});
const info = async (id: string) =>
	(
		await dev().request<{ sessions: SessionInfo[] }, "session.list">(
			"session.list",
			{},
		)
	).sessions.find((s) => s.sessionId === id);
/** A worktree session of the gated repo; its setup waits for `release`. */
async function createGated(prompt: string) {
	const { sessionId } = await dev().request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: repo, prompt, worktree: {} });
	opened.push(sessionId);
	await waitFor(
		async () => (await info(sessionId))?.setup !== undefined,
		"the session lists as setting up",
	);
	return sessionId;
}
const release = (id: string) => writeFile(join(gates, id), "");
const outJsonl = (id: string) =>
	join(paths.stateDir, "sessions", id, "out.jsonl");

const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const pane = (page: Page) => chat(page).locator("section.pane.chat");
const items = (page: Page) => pane(page).locator(".items");
const toast = (page: Page) => chat(page).locator("fox-toast .text");
async function openSession(page: Page, id: string) {
	await page
		.locator("nav.tabs")
		.getByRole("button", { name: "Chat", exact: true })
		.click();
	await chat(page).waitFor();
	await chat(page).locator(`button.session[data-session="${id}"]`).click();
	await waitFor(
		async () =>
			(await chat(page)
				.locator(`button.session.active[data-session="${id}"]`)
				.count()) === 1,
		"row active",
	);
	await pane(page).waitFor();
}

describe("session.history while the worktree setup runs (FOX-99)", () => {
	let ac1: string | undefined;
	const live: number[] = [];
	let liveResult = false;

	test("a worktree session whose setup still runs, no out.jsonl yet: session.history from 0 succeeds with no events, nextSeq 0, more false [FOX-99 AC1]", async () => {
		dev().on((m) => {
			if (m.type === "session.event" && m.body.sessionId === ac1) {
				live.push(m.body.seq);
				if ((m.body.event as { type?: string }).type === "result")
					liveResult = true;
			}
		});
		ac1 = await createGated("AC1 還在 setup");
		const s = await info(ac1);
		assert.ok(s?.setup !== undefined, "setup still runs");
		await assert.rejects(stat(outJsonl(ac1)), /ENOENT/, "no out.jsonl yet");
		const h = await historyOf(ac1);
		assert.deepEqual(h.events, []);
		assert.equal(h.nextSeq, 0);
		assert.equal(h.more, false);
	});

	test("the AC1 session after its setup and claude's output: history from 0 starts at seq 0 and matches the seqs the live stream delivered [FOX-99 AC2]", async () => {
		assert.ok(ac1, "the AC1 session");
		const id = ac1;
		await release(id);
		// Wait on the live stream, not history: the result is in out.jsonl then.
		await waitFor(async () => liveResult, "first result (live)", 20_000);
		await waitFor(
			async () => live.length === (await historyOf(id)).events.length,
			"the live stream caught up",
		);
		const h = await historyOf(id);
		const seqs = h.events.map((e) => e.seq);
		assert.equal(seqs[0], 0, "starts at seq 0");
		assert.deepEqual(
			seqs,
			seqs.map((_, i) => i),
			"0, 1, 2, …",
		);
		assert.deepEqual(seqs, live, "the same numbers as the live stream");
		assert.equal(h.nextSeq, seqs.length);
		assert.equal(h.more, false);
	});

	btest(
		"the chat page opens a session whose setup still runs: no error toast; after the setup claude's output shows in the conversation [FOX-99 AC3]",
		async (page) => {
			const id = await createGated("AC3 開著等 setup");
			await openSession(page, id);
			// Give #catchUp's session.history time to come back (and fail, before FOX-99).
			const until = Date.now() + 3000;
			while (Date.now() < until) {
				const shown = await toast(page).filter({ visible: true }).count();
				if (shown > 0)
					assert.fail(
						`error toast while setup runs: ${await toast(page).first().textContent()}`,
					);
				await sleep(100);
			}
			assert.ok((await info(id))?.setup !== undefined, "setup still ran");
			await release(id);
			await items(page)
				.locator(".msg.assistant")
				.filter({ hasText: "echo: AC3 開著等 setup" })
				.waitFor({ timeout: 20_000 });
			assert.equal(
				await toast(page).filter({ visible: true }).count(),
				0,
				"no toast after the setup either",
			);
		},
	);

	test("an unknown session id: session.history still fails with no such session [FOX-99 AC4]", async () => {
		await assert.rejects(
			historyOf("00000000-0000-4000-8000-000000000000"),
			/no such session/,
		);
	});
});
