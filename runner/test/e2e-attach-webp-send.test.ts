/**
 * FOX-168 end to end: the chat box with three lines of text and one image,
 * Ctrl+Enter, sends one session.send with that text and the page's WebP
 * (FOX-159 re-encodes every attached image), the box empties and is back to
 * one line, the thumbnail is gone. One hub (web build), a NOVA runner with
 * the fake claude (auto-start off), a DeviceClient that makes sessions, one
 * page paired with NOVA whose signed commands are read off its socket
 * (`framesent`).
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
	type SessionHistory,
	type SigningKey,
} from "@fox/shared";
import type { Page } from "playwright";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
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
	webDirs,
} from "./fixtures/browser.ts";
import { connectDevice, startHub, type TestHub } from "./fixtures/hub.ts";
import { png } from "./fixtures/png.mjs";
import { gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

let tmp: string;
let repo: string;
let hub: TestHub | undefined;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let paths: RunnerPaths;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let admin: (AdminPage & { refreshHeaders(): Promise<void> }) | undefined;
/** The signed commands the page sent: type and body. */
const cmds: { type: string; body: unknown }[] = [];

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-attach-webp-"));
	repo = gitRepo(join(tmp, "repo"));
	const repos: Repo[] = [{ name: "repo", path: repo }];
	const tickets = new TicketStore(join(tmp, "hub.db"), undefined, repos);
	const runners = new RunnerStore(":memory:");
	web = await webDirs();
	const built = buildWeb(web);
	hub = await startHub({ web, tickets, runners, repos, log: () => {} });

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
	runners.add(runnerKey.pub, "NOVA", "nova");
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
});

after(async () => {
	await closeBrowser();
	device?.close();
	await runner?.stop();
	hub?.made.close();
	hub?.server.close();
	if (tmp) await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

/** The page, paired with NOVA, its socket's commands collected into `cmds`. */
async function page(): Promise<AdminPage> {
	await launchBrowser();
	if (!admin) {
		admin = await openAdmin(hub?.http ?? "", ownerHeaders);
		admin.page.on("websocket", (ws) => {
			ws.on("framesent", (f) => {
				if (typeof f.payload !== "string") return;
				try {
					const m = JSON.parse(f.payload) as {
						t?: string;
						env?: { type: string; body: unknown };
					};
					if (m.t === "cmd" && m.env)
						cmds.push({ type: m.env.type, body: m.env.body });
				} catch {}
			});
		});
		await pairInPage(admin.page, controlSocket(paths), "Playwright FOX-168");
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
	}
	await admin.refreshHeaders();
	return admin;
}

const dev = () => device as DeviceClient;
const chat = (p: Page) => p.locator("fox-app main > fox-chat");
const pane = (p: Page) => chat(p).locator("section.pane.chat");
const box = (p: Page) => pane(p).locator(".composer textarea");
const thumbs = (p: Page) => pane(p).locator(".composer fox-attach img.thumb");

test("chat box, three lines and one image, Ctrl+Enter: one session.send with the three lines and the page's WebP (image/webp); the box empties, is back to one line, the thumbnail is gone [FOX-168 AC2]", async () => {
	const a = await page();
	a.errors.length = 0;
	const p = a.page;
	const { sessionId: id } = await dev().request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: repo, prompt: "AC2 起點" });
	await waitFor(
		async () =>
			(
				await dev().request<SessionHistory, "session.history">(
					"session.history",
					{ sessionId: id, fromSeq: 0 },
				)
			).events.some((e) => (e.event as { type?: string }).type === "result"),
		"first result",
	);
	await p.evaluate((h) => {
		location.hash = h;
	}, `#/chat/${id}`);
	await pane(p).waitFor();
	const t = box(p);
	await t.waitFor();
	const height = () => t.evaluate((e) => e.getBoundingClientRect().height);
	const one = await height();
	await t.click();
	await p.keyboard.type("第一行");
	await p.keyboard.press("Enter");
	await p.keyboard.type("第二行\n第三行");
	assert.ok((await height()) > one * 2, "grew with three lines");
	await pane(p)
		.locator('.composer fox-attach input[type="file"]')
		.setInputFiles({
			name: "shot.png",
			mimeType: "image/png",
			buffer: png(0),
		});
	await thumbs(p).waitFor();
	cmds.length = 0;
	await p.keyboard.press("ControlOrMeta+Enter");
	await waitFor(async () => (await t.inputValue()) === "", "box emptied");
	await sleep(300);
	const sends = cmds.filter((c) => c.type === "session.send");
	assert.equal(sends.length, 1, JSON.stringify(cmds.map((c) => c.type)));
	const body = sends[0].body as {
		sessionId: string;
		text: string;
		images?: { mediaType: string; data: string }[];
	};
	assert.equal(body.sessionId, id);
	assert.equal(body.text, "第一行\n第二行\n第三行");
	assert.equal(body.images?.length, 1, "one image");
	const img = body.images?.[0];
	assert.ok(img, "the image");
	assert.equal(img.mediaType, "image/webp");
	const bytes = Buffer.from(img.data, "base64");
	assert.equal(bytes.toString("ascii", 0, 4), "RIFF", "a RIFF file");
	assert.equal(bytes.toString("ascii", 8, 12), "WEBP", "a WebP file");
	assert.ok(Math.abs((await height()) - one) < 1, "back to one line");
	assert.equal(await thumbs(p).count(), 0, "thumbnail gone");
	await sleep(100);
	assert.deepEqual(a.errors, []);
});
