/**
 * FOX-95 end to end: images in the first message of 新對話 and ＋ 新工單,
 * in headless Chromium (fixtures/browser.ts). One hub with the ticket
 * store and web build, a NOVA runner with the fake claude (auto-start
 * off), the page paired with it, and a DeviceClient (a second paired
 * device) that signs raw session.create commands and reads histories.
 * Two repos: a plain one and one whose worktree-setup script runs.
 * The runner is stopped by the last test (no runner to start on).
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type ImageAttachment,
	type Repo,
	type SessionHistory,
	type SessionInfo,
	type SigningKey,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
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
	pasteImage,
	webDirs,
} from "./fixtures/browser.ts";
import { connectDevice, sessionInit, startHub } from "./fixtures/hub.ts";
import { noisyPng, png } from "./fixtures/png.mjs";
import {
	button,
	reloadTickets,
	ticketNew,
	ticketsTab,
	ticketToast,
} from "./fixtures/tickets-ui.ts";
import { gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

const PLAIN = "plain-repo";
const SETUP = "setup-repo";

let tmp: string;
let plainRepo: string;
let setupRepo: string;
let server: Awaited<ReturnType<typeof startHub>>["server"] | undefined;
let made: Awaited<ReturnType<typeof startHub>>["made"] | undefined;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let admin: AdminPage | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let paths: RunnerPaths;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-first-images-"));
	plainRepo = gitRepo(join(tmp, PLAIN));
	setupRepo = gitRepo(join(tmp, SETUP), {
		".fox/worktree-setup": "sleep 0.3\necho ran > .setup-ran\n",
		".gitignore": ".setup-ran\n",
	});
	const repos: Repo[] = [
		{ name: PLAIN, path: plainRepo },
		{ name: SETUP, path: setupRepo },
	];
	const config = loadConfig({
		OWNER_EMAILS: OWNER,
		ACCESS_TEAM_DOMAIN: TEAM,
		ACCESS_AUD_HUB: "aud-hub",
		ACCESS_AUD_ADMIN: "aud-admin",
		ACCESS_AUD_RUNNER: "aud-runner",
	});
	const store = new RunnerStore(join(tmp, "hub.db"));
	const tickets = new TicketStore(join(tmp, "tickets.db"), undefined, repos);
	web = await webDirs();
	const built = buildWeb(web);
	const hub = await startHub({
		config,
		web,
		runners: store,
		tickets,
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
		await pairInPage(admin.page, controlSocket(paths), "Playwright FOX-95");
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
const history = async (sessionId: string) =>
	(
		await dev().request<SessionHistory, "session.history">("session.history", {
			sessionId,
			fromSeq: 0,
		})
	).events.map((e) => e.event as Record<string, unknown>);
const list = async () =>
	(
		await dev().request<{ sessions: SessionInfo[] }, "session.list">(
			"session.list",
			{},
		)
	).sessions;
const results = async (id: string) =>
	(await history(id)).filter((e) => e.type === "result");
/** The session that was not in `had`, once the runner lists it. */
const newSession = (had: Set<string>, what: string) =>
	waitFor(async () => (await list()).find((s) => !had.has(s.sessionId)), what);
const ids = async () => new Set((await list()).map((s) => s.sessionId));
/** The first result's text, once there is one. */
const firstResult = (id: string) =>
	waitFor(
		async () => (await results(id))[0]?.result as string | undefined,
		"first result",
		20_000,
	);
/** The content block types of the session's first user line (claude's replay). */
const firstUserTypes = async (id: string) => {
	const u = (await history(id)).find(
		(e) => e.type === "user" && !JSON.stringify(e).includes('"tool_result"'),
	);
	const content = (u?.message as { content?: unknown } | undefined)?.content;
	return Array.isArray(content)
		? content.map((c) => (c as { type: string }).type)
		: [typeof content];
};

const tiny = png(0);
/** What the fake claude echoes for it: the page sends it as a WebP (FOX-159). */
const tinyTag = /\[圖：image\/webp \d+B\]$/;
const shot = { name: "shot.png", mimeType: "image/png", buffer: tiny };
const huge = {
	name: "huge.png",
	mimeType: "image/png",
	// Pure noise: still over 512 KB once shrunk to WebP (FOX-159).
	buffer: noisyPng(1568, 1568, 256),
};
const svg = {
	name: "pic.svg",
	mimeType: "image/svg+xml",
	buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
};
/** Short: before FOX-95 the forms have no <fox-attach> at all. */
const SHORT = { timeout: 5000 };

const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const pane = (page: Page) => chat(page).locator("section.pane.chat");
const chatToast = (page: Page) => chat(page).locator("fox-toast .text");
const items = (page: Page) => pane(page).locator(".items");

async function newChatForm(page: Page) {
	await page
		.locator("nav.tabs")
		.getByRole("button", { name: "Chat", exact: true })
		.click();
	await chat(page).waitFor();
	await button(chat(page), "+ New chat").click();
	const form = chat(page).locator("section.pane.new");
	await form.getByRole("heading", { name: "New chat" }).waitFor();
	return form;
}
async function newTicketForm(page: Page) {
	await reloadTickets(page);
	await button(ticketsTab(page), "+ New ticket").click();
	await ticketNew(page).getByLabel("What do you want to build?").waitFor();
	return ticketNew(page);
}
const fileInput = (form: Locator) =>
	form.locator('fox-attach input[type="file"]');
const thumbs = (form: Locator) => form.locator("fox-attach img.thumb");

describe("images in the first message of 新對話 and ＋ 新工單 (FOX-95)", () => {
	btest(
		"新對話 plain mode with text and a PNG from the image button: the first user message shows the text and its thumbnail, and claude saw the image [FOX-95 AC1]",
		async (page) => {
			const form = await newChatForm(page);
			await form.getByLabel("Directory").selectOption(PLAIN);
			await form.getByLabel("Mode").selectOption("plain");
			await form.getByLabel("Prompt").fill("AC1 看這張圖");
			await fileInput(form).setInputFiles(shot, SHORT);
			await thumbs(form).waitFor(SHORT);
			const had = await ids();
			await button(form, "Start plain chat").click();
			const s = await newSession(had, "the new session");
			const result = await firstResult(s.sessionId);
			assert.ok(result.startsWith("echo: AC1 看這張圖 "), result);
			assert.match(result, tinyTag);
			assert.deepEqual(await firstUserTypes(s.sessionId), ["text", "image"]);
			const bubble = items(page)
				.locator(".msg.user:not(.pending)")
				.filter({ hasText: "AC1 看這張圖" });
			await bubble.locator("fox-thumbs img.thumb").waitFor();
			await items(page)
				.locator(".msg.assistant")
				.filter({ hasText: tinyTag })
				.waitFor();
		},
	);

	btest(
		"＋ 新工單 with a pasted image: 開始討論 starts a planner (scratch dir, planner rules) whose first message carries the image [FOX-95 AC2]",
		async (page) => {
			const box = await newTicketForm(page);
			await box.getByLabel("Repo").selectOption(PLAIN);
			const text = box.getByLabel("What do you want to build?");
			await text.fill("AC2 照這張設計稿做");
			await pasteImage(text, shot);
			await thumbs(box).waitFor(SHORT);
			const had = await ids();
			await button(box, "Start planning").click();
			const s = await newSession(had, "the planner session");
			assert.equal(s.planner, true);
			const init = await sessionInit<{ argv: string[]; cwd: string }>(
				dev(),
				s.sessionId,
			);
			assert.equal(
				init.cwd,
				join(paths.stateDir, "planners", s.sessionId),
				"in the planner's scratch dir",
			);
			assert.equal(init.argv[init.argv.indexOf("--add-dir") + 1], plainRepo);
			assert.match(
				init.argv[init.argv.indexOf("--append-system-prompt") + 1],
				/Quick Brown Fox planner session/,
			);
			const result = await firstResult(s.sessionId);
			assert.ok(result.startsWith("echo: AC2 照這張設計稿做 "), result);
			assert.match(result, tinyTag);
			assert.deepEqual(await firstUserTypes(s.sessionId), ["text", "image"]);
		},
	);

	btest(
		"新對話 and ＋ 新工單: an image over the cap or of a type not allowed is not kept and the toast gives imageProblem's reason [FOX-95 AC3]",
		async (page) => {
			const form = await newChatForm(page);
			await form.getByLabel("Prompt").fill("AC3 新對話");
			await fileInput(form).setInputFiles(huge, SHORT);
			await chatToast(page)
				.filter({ hasText: /Images too large.*512 KB/ })
				.waitFor(SHORT);
			assert.equal(await thumbs(form).count(), 0);
			await fileInput(form).setInputFiles(svg, SHORT);
			await chatToast(page)
				.filter({ hasText: /Unsupported image type: image\/svg\+xml/ })
				.waitFor(SHORT);
			assert.equal(await thumbs(form).count(), 0);

			const box = await newTicketForm(page);
			await box.getByLabel("What do you want to build?").fill("AC3 新工單");
			await fileInput(box).setInputFiles(huge, SHORT);
			await ticketToast(page)
				.filter({ hasText: /Images too large.*512 KB/ })
				.waitFor(SHORT);
			assert.equal(await thumbs(box).count(), 0);
			await fileInput(box).setInputFiles(svg, SHORT);
			await ticketToast(page)
				.filter({ hasText: /Unsupported image type: image\/svg\+xml/ })
				.waitFor(SHORT);
			assert.equal(await thumbs(box).count(), 0);
		},
	);

	test("a paired device's own session.create with images over the cap or of a wrong type: the ack fails with the reason and no session is made [FOX-95 AC4]", async () => {
		const had = await ids();
		const cases: [ImageAttachment[], RegExp][] = [
			[
				[{ mediaType: "image/png", data: png(600 * 1024).toString("base64") }],
				/Images too large/,
			],
			[
				[{ mediaType: "image/svg+xml", data: tiny.toString("base64") }],
				/Unsupported image type/,
			],
			[
				[
					{
						mediaType: "image/png",
						data: Buffer.from(
							"ffd8ffe000104a46494600010100000100010000ffd9",
							"hex",
						).toString("base64"),
					},
				],
				/File header does not match the type/,
			],
		];
		for (const [images, why] of cases) {
			const body = { cwd: plainRepo, prompt: "AC4 偷渡", images };
			const ack = await dev().command("session.create", body, 10_000);
			assert.equal(ack.ok, false, `refused: ${why}`);
			assert.match(ack.error ?? "", why);
		}
		await sleep(300);
		assert.deepEqual(await ids(), had, "no session made");
	});

	btest(
		"新對話 with a / prompt and an image: 開始 is greyed out; a signed session.create like that is refused and makes no session [FOX-95 AC5]",
		async (page) => {
			const form = await newChatForm(page);
			await form.getByLabel("Directory").selectOption(PLAIN);
			await form.getByLabel("Mode").selectOption("plain");
			await fileInput(form).setInputFiles(shot, SHORT);
			await thumbs(form).waitFor(SHORT);
			await form.getByLabel("Prompt").fill("/compact");
			await waitFor(
				async () => button(form, "Start plain chat").isDisabled(),
				"Start greyed out",
				5000,
			);
			// Without the / it can start again.
			await form.getByLabel("Prompt").fill("compact");
			await waitFor(
				async () => !(await button(form, "Start plain chat").isDisabled()),
				"Start back",
				5000,
			);
			// The form stays for the next test: leave it with no image.
			await form.getByRole("button", { name: "Remove this image" }).click();
			await thumbs(form).waitFor({ state: "detached", ...SHORT });

			const had = await ids();
			const body = {
				cwd: plainRepo,
				prompt: "  /compact",
				images: [{ mediaType: "image/png", data: tiny.toString("base64") }],
			};
			const ack = await dev().command("session.create", body, 10_000);
			assert.equal(ack.ok, false, "refused");
			assert.match(ack.error ?? "", /slash/);
			await sleep(300);
			assert.deepEqual(await ids(), had, "no session made");
		},
	);

	btest(
		"新對話 in its own worktree of a repo with a setup script, with an image: after the setup the first message to claude carries the image [FOX-95 AC6]",
		async (page) => {
			const form = await newChatForm(page);
			await form.getByLabel("Directory").selectOption(SETUP);
			await form.getByLabel("Mode").selectOption("worktree");
			await form.getByLabel("Prompt").fill("AC6 worktree 圖");
			await fileInput(form).setInputFiles(shot, SHORT);
			await thumbs(form).waitFor(SHORT);
			const had = await ids();
			await button(form, "Start").click();
			const s = await newSession(had, "the worktree session");
			// No out.jsonl (so no history) until claude starts after the setup.
			await waitFor(
				async () =>
					(await list()).find((x) => x.sessionId === s.sessionId && !x.setup),
				"setup over",
				20_000,
			);
			const result = await firstResult(s.sessionId);
			assert.match(result, /AC6 worktree 圖/);
			assert.match(result, tinyTag);
			assert.deepEqual(await firstUserTypes(s.sessionId), ["text", "image"]);
			// The setup did run first.
			await stat(join(paths.stateDir, "sessions", s.sessionId, "setup.log"));
			await stat(join(paths.stateDir, "worktrees", s.sessionId, ".setup-ran"));
		},
	);

	// Last: it stops the runner.
	btest(
		"＋ 新工單 with an image and no runner to take it: 開始討論 fails, the toast says why, the text and the image stay [FOX-95 AC7]",
		async (page) => {
			const box = await newTicketForm(page);
			const text = box.getByLabel("What do you want to build?");
			await text.fill("AC7 沒有 runner");
			await fileInput(box).setInputFiles(shot, SHORT);
			await thumbs(box).waitFor(SHORT);
			await runner?.stop();
			runner = undefined;
			await page.locator("header").getByText("NOVA offline").waitFor();
			await button(box, "Start planning").click();
			await ticketToast(page)
				.filter({ hasText: /No runner available|offline/ })
				.waitFor();
			assert.equal(await ticketNew(page).count(), 1, "still on the form");
			assert.equal(await text.inputValue(), "AC7 沒有 runner");
			assert.equal(await thumbs(box).count(), 1, "the image stays");
		},
	);
});
