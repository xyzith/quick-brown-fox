/**
 * FOX-159 end to end: <fox-attach> shrinks and re-encodes every image in the
 * page before it is sent (long edge at most 1568 px, WebP), so a phone
 * screenshot of 1–3 MB can be attached in the chat box, 新對話 and ＋ 新工單.
 * One hub (ticket store, web build), a NOVA runner with the fake claude
 * (auto-start off), a DeviceClient that makes sessions, and one page
 * paired with NOVA (fixtures/tickets-ui.ts pairedPage).
 *
 * What claude got is read from the session's out.jsonl: the fake claude
 * replays each user line it read on stdin, image blocks with their data.
 * Test pictures are real PNGs (fixtures/png.mjs noisyPng): a 1080×2400
 * screenshot of about 2 MB (WebP of it: some KB), a 400×300 one, and a
 * 1080×2400 picture of pure noise whose WebP alone is over 512 KiB.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	IMAGE_MAX_BYTES,
	type Repo,
	type SessionInfo,
	type SigningKey,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import {
	buildWeb,
	closeBrowser,
	pasteImage,
	webDirs,
} from "./fixtures/browser.ts";
import { connectDevice, startHub, type TestHub } from "./fixtures/hub.ts";
import { noisyPng } from "./fixtures/png.mjs";
import {
	button,
	pairedPage,
	reloadTickets,
	ticketNew,
	ticketsTab,
	ticketToast,
} from "./fixtures/tickets-ui.ts";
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

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-image-compress-"));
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

const page = pairedPage(
	() => hub?.http ?? "",
	ownerHeaders,
	() => controlSocket(paths),
);

/** A browser test on the paired page: no console or page errors after it. */
const btest = (name: string, fn: (p: Page) => Promise<void>) =>
	test(name, async () => {
		const a = await page();
		a.errors.length = 0;
		await fn(a.page);
		await sleep(100);
		assert.deepEqual(a.errors, []);
	});

const dev = () => device as DeviceClient;
const list = async () =>
	(
		await dev().request<{ sessions: SessionInfo[] }, "session.list">(
			"session.list",
			{},
		)
	).sessions;
const ids = async () => new Set((await list()).map((s) => s.sessionId));
const newSession = (had: Set<string>, what: string) =>
	waitFor(async () => (await list()).find((s) => !had.has(s.sessionId)), what);

// ---- test pictures ----

const SHOT_W = 1080;
const SHOT_H = 2400;
/** A phone screenshot: real 1080×2400 PNG, about 2 MB. */
const screenshot = (seed = 1) => ({
	name: `screenshot-${seed}.png`,
	mimeType: "image/png",
	buffer: noisyPng(SHOT_W, SHOT_H, 3, seed),
});
const shot = screenshot();
const small = {
	name: "small.png",
	mimeType: "image/png",
	buffer: noisyPng(400, 300, 3),
};
/** Pure noise: its WebP alone is over IMAGE_MAX_BYTES. */
const noise = {
	name: "noise.png",
	mimeType: "image/png",
	buffer: noisyPng(SHOT_W, SHOT_H, 256, 7),
};

/** A WebP file's canvas size, from its VP8 / VP8L / VP8X header. */
function webpSize(b: Buffer): { width: number; height: number } {
	assert.equal(b.toString("ascii", 0, 4), "RIFF", "a RIFF file");
	assert.equal(b.toString("ascii", 8, 12), "WEBP", "a WebP file");
	const kind = b.toString("ascii", 12, 16);
	if (kind === "VP8 ")
		return {
			width: b.readUInt16LE(26) & 0x3fff,
			height: b.readUInt16LE(28) & 0x3fff,
		};
	if (kind === "VP8L") {
		const bits = b.readUInt32LE(21);
		return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
	}
	if (kind === "VP8X")
		return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
	throw new Error(`unknown WebP chunk ${kind}`);
}

interface Got {
	mediaType: string;
	bytes: Buffer;
}
/**
 * The images of each user line claude read, from its replays in the
 * session's out.jsonl (lines without images give []).
 */
async function claudeGot(id: string): Promise<Got[][]> {
	const text = await readFile(
		join(paths.stateDir, "sessions", id, "out.jsonl"),
		"utf8",
	).catch(() => "");
	const lines: Got[][] = [];
	for (const l of text.split("\n")) {
		if (!l.trim()) continue;
		const e = JSON.parse(l) as {
			type?: string;
			message?: { content?: unknown };
		};
		const content = e.message?.content;
		if (e.type !== "user" || !Array.isArray(content)) continue;
		if (JSON.stringify(content).includes('"tool_result"')) continue;
		lines.push(
			content
				.filter((c) => c?.type === "image")
				.map((c) => ({
					mediaType: c.source?.media_type,
					bytes: Buffer.from(c.source?.data ?? "", "base64"),
				})),
		);
	}
	return lines;
}
/** The images of the first user line claude read that has any. */
const firstImages = (id: string) =>
	waitFor(
		async () => (await claudeGot(id)).find((imgs) => imgs.length > 0),
		"claude read a line with images",
		20_000,
	);
/** Every image is a WebP whose long edge is at most 1568 px; their sizes. */
function assertShrunkWebp(imgs: Got[]) {
	return imgs.map((img, i) => {
		assert.equal(img.mediaType, "image/webp", `image ${i + 1}: media type`);
		const size = webpSize(img.bytes);
		assert.ok(
			Math.max(size.width, size.height) <= 1568,
			`image ${i + 1}: long edge ${size.width}×${size.height} ≤ 1568`,
		);
		return size;
	});
}

// ---- the page ----

const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const pane = (page: Page) => chat(page).locator("section.pane.chat");
const chatToast = (page: Page) => chat(page).locator("fox-toast .text");
const composer = (page: Page) => pane(page).locator(".composer");
const box = (page: Page) => composer(page).locator("textarea");
const sendButton = (page: Page) => composer(page).locator("button.send");
const fileInput = (scope: Locator) =>
	scope.locator('fox-attach input[type="file"]');
const thumbs = (scope: Locator) => scope.locator("fox-attach img.thumb");

/**
 * Wait for `scope`'s <fox-attach> to show `n` thumbnails; a toast first
 * (the page refused the image) fails with its text.
 */
async function attached(scope: Locator, toast: Locator, n: number) {
	await waitFor(
		async () => {
			if (await toast.isVisible())
				throw new Error(
					`refused: ${(await toast.textContent()) ?? ""} (wanted ${n} thumbnails)`,
				);
			return (await thumbs(scope).count()) === n;
		},
		`${n} thumbnails`,
		20_000,
	);
}
/** Dismiss a toast an earlier test left in `scope` (the Chat or Tickets tab). */
async function clearToast(scope: Locator) {
	const x = scope.locator("fox-toast").getByRole("button", { name: "Dismiss" });
	if (await x.isVisible()) await x.click();
}

/** A session made by the device, open in the Chat tab. */
async function openNewSession(page: Page, prompt: string) {
	const { sessionId } = await dev().request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: repo, prompt });
	await waitFor(
		async () => (await claudeGot(sessionId)).length > 0,
		"first line read",
	);
	await page
		.locator("nav.tabs")
		.getByRole("button", { name: "Chat", exact: true })
		.click();
	await chat(page).waitFor();
	await chat(page)
		.locator(`button.session[data-session="${sessionId}"]`)
		.click();
	// The pane of the session clicked, with its history: an older pane, or
	// one rebuilt while an image is shrunk, would drop the attach.
	await chat(page)
		.locator(`button.session.active[data-session="${sessionId}"]`)
		.waitFor();
	await pane(page)
		.locator(".items .msg.user")
		.filter({ hasText: prompt })
		.waitFor();
	return sessionId;
}
/** Send what the composer holds; claude reads it as its line number `n` (0 based). */
async function sendAndRead(page: Page, id: string, text: string, n: number) {
	await box(page).fill(text);
	await sendButton(page).click();
	return waitFor(
		async () => (await claudeGot(id))[n],
		`claude read line ${n + 1}`,
		20_000,
	);
}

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

describe("images are shrunk to WebP in the page before they are sent (FOX-159)", () => {
	test("the test pictures are what the spec says: a real 1080×2400 PNG of about 2 MB, a 400×300 PNG", () => {
		assert.equal(shot.buffer.readUInt32BE(16), SHOT_W);
		assert.equal(shot.buffer.readUInt32BE(20), SHOT_H);
		assert.ok(
			shot.buffer.length > 1.8e6 && shot.buffer.length < 2.4e6,
			`about 2 MB: ${shot.buffer.length}`,
		);
		assert.ok(shot.buffer.length > IMAGE_MAX_BYTES, "over the cap as it is");
		assert.equal(small.buffer.readUInt32BE(16), 400);
		assert.equal(small.buffer.readUInt32BE(20), 300);
	});

	btest(
		"chat box: a 2 MB 1080×2400 PNG screenshot from the file picker shows as a thumbnail with no error, and claude gets a WebP whose long edge is at most 1568 px [FOX-159 AC1]",
		async (page) => {
			const id = await openNewSession(page, "AC1 起點");
			const toast = chatToast(page);
			await clearToast(chat(page));
			await fileInput(composer(page)).setInputFiles(shot);
			await attached(composer(page), toast, 1);
			const imgs = await sendAndRead(page, id, "AC1 看這張截圖", 1);
			assert.equal(imgs.length, 1, "one image");
			const [size] = assertShrunkWebp(imgs);
			assert.equal(size.height, 1568, "the long edge is shrunk to 1568");
			assert.ok(
				Math.abs(size.width - (SHOT_W * 1568) / SHOT_H) <= 1,
				`the aspect ratio stays: ${size.width}×${size.height}`,
			);
			assert.ok(!(await toast.isVisible()), "no error");
		},
	);

	btest(
		"新對話: a pasted 2 MB screenshot is attached and goes with the first message; claude gets it as a shrunk WebP [FOX-159 AC2]",
		async (page) => {
			const form = await newChatForm(page);
			const toast = chatToast(page);
			await clearToast(chat(page));
			await form.getByLabel("Directory").selectOption("repo");
			await form.getByLabel("Mode").selectOption("plain");
			const prompt = form.getByLabel("Prompt");
			await prompt.fill("AC2 新對話 看截圖");
			await pasteImage(prompt, shot);
			await attached(form, toast, 1);
			const had = await ids();
			await button(form, "Start plain chat").click();
			const s = await newSession(had, "the new session");
			const imgs = await firstImages(s.sessionId);
			assert.equal(imgs.length, 1);
			assertShrunkWebp(imgs);
		},
	);

	btest(
		"＋ 新工單: a pasted 2 MB screenshot is attached to the first message, and the planner session gets it as a shrunk WebP [FOX-159 AC2]",
		async (page) => {
			const form = await newTicketForm(page);
			const toast = ticketToast(page);
			await clearToast(ticketsTab(page));
			await form.getByLabel("Repo").selectOption("repo");
			const text = form.getByLabel("What do you want to build?");
			await text.fill("AC2 新工單 照這張截圖");
			await pasteImage(text, shot);
			await attached(form, toast, 1);
			const had = await ids();
			await button(form, "Start planning").click();
			const s = await newSession(had, "the planner session");
			assert.equal(s.planner, true);
			const imgs = await firstImages(s.sessionId);
			assert.equal(imgs.length, 1);
			assertShrunkWebp(imgs);
		},
	);

	btest(
		"chat box: a 400×300 PNG (long edge under 1568) is sent as a WebP of the same 400×300 [FOX-159 AC3]",
		async (page) => {
			const id = await openNewSession(page, "AC3 起點");
			const toast = chatToast(page);
			await clearToast(chat(page));
			await fileInput(composer(page)).setInputFiles(small);
			await attached(composer(page), toast, 1);
			const imgs = await sendAndRead(page, id, "AC3 小圖", 1);
			assert.equal(imgs.length, 1);
			assert.equal(imgs[0].mediaType, "image/webp");
			assert.deepEqual(webpSize(imgs[0].bytes), { width: 400, height: 300 });
		},
	);

	btest(
		"chat box: three big screenshots attached, a fourth too: all four (8 MB as PNG, within 512 KiB as WebP) are sent [FOX-159 AC4]",
		async (page) => {
			const id = await openNewSession(page, "AC4 起點");
			const toast = chatToast(page);
			await clearToast(chat(page));
			const shots = [1, 2, 3, 4].map((n) => screenshot(n));
			for (const [i, s] of shots.entries()) {
				await fileInput(composer(page)).setInputFiles(s);
				await attached(composer(page), toast, i + 1);
			}
			const imgs = await sendAndRead(page, id, "AC4 四張", 1);
			assert.equal(imgs.length, 4, "all four");
			assertShrunkWebp(imgs);
			const total = imgs.reduce((n, i) => n + i.bytes.length, 0);
			assert.ok(total <= IMAGE_MAX_BYTES, `total ${total} ≤ 512 KiB`);
		},
	);

	btest(
		"chat box: three screenshots attached, a fourth whose WebP is still too big: Images too large, and it is not attached [FOX-159 AC4]",
		async (page) => {
			await openNewSession(page, "AC4 超過起點");
			const toast = chatToast(page);
			await clearToast(chat(page));
			for (const n of [1, 2, 3]) {
				await fileInput(composer(page)).setInputFiles(screenshot(n));
				await attached(composer(page), toast, n);
			}
			await fileInput(composer(page)).setInputFiles(noise);
			await toast
				.filter({ hasText: /Images too large.*512 KB/ })
				.waitFor({ timeout: 20_000 });
			assert.equal(await thumbs(composer(page)).count(), 3, "not attached");
			// Leave the composer empty for whatever comes next.
			for (let n = 3; n > 0; n--) {
				await composer(page)
					.getByRole("button", { name: "Remove this image" })
					.first()
					.click();
				await waitFor(
					async () => (await thumbs(composer(page)).count()) === n - 1,
					"removed",
				);
			}
		},
	);
});
