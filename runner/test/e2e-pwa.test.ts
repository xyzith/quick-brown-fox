/**
 * FOX-137 end to end: /admin as an installable web app. The manifest is found
 * the way a browser finds it (the page's <link rel="manifest">), its icons
 * are downloaded, Chromium itself says whether the page can be installed, and
 * with system safe areas set the open chat keeps its controls inside them.
 * One hub with the web build, a NOVA runner with the fake claude (auto-start
 * off), a page paired with it and a DeviceClient to set the session up.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { generateSigningKey, type Repo } from "@fox/shared";
import { chromium, type Page } from "playwright";
import { RunnerStore } from "../../hub/src/runners.ts";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import {
	buildWeb,
	closeBrowser,
	openAdmin,
	webDirs,
} from "./fixtures/browser.ts";
import { connectDevice, startHub, type TestHub } from "./fixtures/hub.ts";
import { colorOf } from "./fixtures/tag.ts";
import { pairedPage } from "./fixtures/tickets-ui.ts";
import { gitRepo, sleep, withSync } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

let tmp: string;
let repo: string;
let hub: TestHub;
let paths: RunnerPaths;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-pwa-"));
	repo = withSync(gitRepo(join(tmp, "repo")));
	const repos: Repo[] = [{ name: "repo", path: repo }];
	web = await webDirs();
	await buildWeb(web);
	const runners = new RunnerStore(join(tmp, "hub.db"));
	hub = await startHub({ web, runners, repos, log: () => {} });

	paths = { configDir: join(tmp, "config"), stateDir: join(tmp, "state") };
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	const deviceKey = await generateSigningKey();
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
				{ common_name: "runner.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		selfCheckIntervalMs: 3600_000,
	});
	await runner.start();
	device = await connectDevice(hub.base, deviceKey, runnerKey.pub);
});

after(async () => {
	await closeBrowser();
	device?.close();
	await runner?.stop();
	hub?.made.close();
	hub?.server.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

// ---- the manifest ----

interface Icon {
	src: string;
	sizes: string;
	type: string;
	purpose?: string;
}
interface Manifest {
	name: string;
	display: string;
	start_url: string;
	scope: string;
	background_color: string;
	theme_color: string;
	icons: Icon[];
}

/** The page's manifest link: its absolute URL and crossorigin attribute. */
async function manifestLink(page: Page) {
	const links = await page.locator('link[rel="manifest"]').evaluateAll((ls) =>
		ls.map((l) => ({
			url: (l as HTMLLinkElement).href,
			crossorigin: l.getAttribute("crossorigin"),
		})),
	);
	assert.equal(links.length, 1, 'the page has one <link rel="manifest">');
	return links[0];
}

/** Runs `fn` on a fresh /admin page with its manifest, read as the owner. */
async function withManifest(
	fn: (page: Page, m: Manifest, url: string) => Promise<void>,
) {
	const { context, page } = await openAdmin(hub.http, ownerHeaders);
	try {
		const { url } = await manifestLink(page);
		const res = await fetch(url, { headers: await ownerHeaders() });
		assert.equal(res.status, 200, url);
		await fn(page, (await res.json()) as Manifest, url);
	} finally {
		await context.close();
	}
}

test("Chromium finds the manifest and nothing stops the install [FOX-137 AC1]", async () => {
	// The full Chromium in a persistent profile: the headless shell answers
	// getInstallabilityErrors with [] even without a manifest, and a normal
	// Playwright context is incognito, which cannot install anything.
	const context = await chromium.launchPersistentContext(join(tmp, "profile"), {
		channel: "chromium",
		extraHTTPHeaders: await ownerHeaders(),
	});
	try {
		const page = await context.newPage();
		const errors: string[] = [];
		page.on("console", (m) => {
			// Full Chromium asks for /favicon.ico, which the hub never had (404).
			if (
				m.type() === "error" &&
				m.location().url !== `${hub.http}/favicon.ico`
			)
				errors.push(m.text());
		});
		await page.goto(`${hub.http}/admin`);
		const cdp = await context.newCDPSession(page);
		const { installabilityErrors } = await cdp.send(
			"Page.getInstallabilityErrors",
		);
		assert.deepEqual(installabilityErrors, []);
		const link = await manifestLink(page);
		// Access's login is a cookie; without this the fetch carries none.
		assert.equal(link.crossorigin, "use-credentials");
		const read = await cdp.send("Page.getAppManifest");
		assert.equal(read.url, link.url);
		assert.ok(read.data, "Chromium read the manifest");
		assert.deepEqual(read.errors, []);
		await sleep(100);
		assert.deepEqual(errors, [], "no console errors (CSP included)");
	} finally {
		await context.close();
	}
});

// ---- AC2 ----

/** sRGB bytes (and alpha) of a CSS colour, drawn on a 1x1 canvas in the page. */
const srgb = (page: Page, color: string) =>
	page.evaluate((c) => {
		if (!CSS.supports("color", c)) throw new Error(`not a colour: ${c}`);
		const canvas = new OffscreenCanvas(1, 1);
		const x = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
		x.fillStyle = c;
		x.fillRect(0, 0, 1, 1);
		return [...x.getImageData(0, 0, 1, 1).data];
	}, color);

test("the manifest has the page's title, a standalone window, /admin paths and the dark background [FOX-137 AC2]", () =>
	withManifest(async (page, m, url) => {
		assert.equal(m.name, await page.title());
		assert.equal(m.display, "standalone");

		for (const p of [m.start_url, m.scope, ...m.icons.map((i) => i.src)])
			assert.doesNotMatch(p, /^([a-z][a-z\d+.-]*:|\/\/)/i, "a path, no domain");
		const start = new URL(m.start_url, url).pathname;
		const scope = new URL(m.scope, url).pathname;
		for (const p of [start, scope])
			assert.match(p, /^\/admin(\/|$)/, "within /admin");
		assert.ok(start.startsWith(scope), `${start} is in scope ${scope}`);

		const bg = await srgb(page, await colorOf(page, "--bg"));
		const meta = await page
			.locator('meta[name="theme-color"]')
			.evaluateAll((ms) => ms.map((e) => (e as HTMLMetaElement).content));
		assert.equal(meta.length, 1, "the page has one theme-color");
		for (const [what, color] of [
			["background_color", m.background_color],
			["theme_color", m.theme_color],
			["meta theme-color", meta[0]],
		]) {
			const got = await srgb(page, color);
			assert.ok(
				got.every((v, i) => Math.abs(v - bg[i]) <= 1),
				`${what} ${color} is ${got}, --bg is ${bg}`,
			);
		}
	}));

// ---- AC3, AC4 ----

test("every icon is a PNG of its declared size; 192, 512 and a maskable one are there [FOX-137 AC3]", () =>
	withManifest(async (_page, m, url) => {
		const headers = await ownerHeaders();
		for (const icon of m.icons) {
			const res = await fetch(new URL(icon.src, url), { headers });
			assert.equal(res.status, 200, icon.src);
			assert.equal(res.headers.get("content-type"), "image/png", icon.src);
			assert.equal(icon.type, "image/png", icon.src);
			const png = Buffer.from(await res.arrayBuffer());
			assert.equal(
				png.subarray(0, 8).toString("hex"),
				"89504e470d0a1a0a",
				`${icon.src}: PNG signature`,
			);
			assert.equal(png.toString("latin1", 12, 16), "IHDR", icon.src);
			assert.equal(
				`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`,
				icon.sizes,
				`${icon.src}: real size`,
			);
		}
		const purposes = (i: Icon) => (i.purpose ?? "any").split(/\s+/);
		const plain = m.icons
			.filter((i) => purposes(i).includes("any"))
			.map((i) => i.sizes);
		assert.ok(plain.includes("192x192"), `192x192 in ${plain}`);
		assert.ok(plain.includes("512x512"), `512x512 in ${plain}`);
		assert.ok(
			m.icons.some((i) => purposes(i).includes("maskable")),
			"a maskable icon",
		);
	}));

test("without the Access JWT the manifest and the icons answer 401 like the rest of /admin [FOX-137 AC4]", () =>
	withManifest(async (_page, m, url) => {
		const bare = async (u: string | URL) => {
			const res = await fetch(u);
			return { status: res.status, body: await res.text() };
		};
		const other = await bare(`${hub.http}/admin/api/session`);
		assert.equal(other.status, 401);
		assert.ok(m.icons.length > 0, "the manifest lists icons");
		for (const u of [url, ...m.icons.map((i) => new URL(i.src, url))])
			assert.deepEqual(await bare(u), other, String(u));
	}));

// ---- AC5 ----

const getPage = pairedPage(
	() => hub.http,
	ownerHeaders,
	() => controlSocket(paths),
);

interface Insets {
	top: number;
	right: number;
	bottom: number;
	left: number;
}

/**
 * Opens a chat session on a `width`x`height` screen with `insets` as its
 * system safe area, and checks that every visible control of the page header
 * and of the chat (and those matching `extra`) lies inside it.
 */
async function controlsInSafeArea(
	{ width, height }: { width: number; height: number },
	insets: Insets,
	extra: string[] = [],
) {
	const { page, context, errors } = await getPage();
	errors.length = 0;
	const { sessionId } = await (device as DeviceClient).request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: repo, prompt: "hello" });
	await page.setViewportSize({ width, height });
	const cdp = await context.newCDPSession(page);
	try {
		await cdp.send("Emulation.setSafeAreaInsetsOverride", {
			insets: {
				...insets,
				topMax: insets.top,
				rightMax: insets.right,
				bottomMax: insets.bottom,
				leftMax: insets.left,
			},
		});
		const env = await page.evaluate(() => {
			const probe = document.createElement("div");
			probe.style.padding =
				"env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
			document.body.append(probe);
			const s = getComputedStyle(probe);
			const got = {
				top: Number.parseFloat(s.paddingTop),
				right: Number.parseFloat(s.paddingRight),
				bottom: Number.parseFloat(s.paddingBottom),
				left: Number.parseFloat(s.paddingLeft),
			};
			probe.remove();
			return got;
		});
		assert.deepEqual(env, insets, "the page sees the safe area");

		await page.evaluate((id) => {
			location.hash = `#/chat/${id}`;
		}, sessionId);
		const chat = page.locator("fox-app main > fox-chat section.pane.chat");
		await chat.locator(".composer textarea").waitFor();
		await chat.getByRole("button", { name: "Close", exact: true }).waitFor();

		const outside: string[] = [];
		for (const selector of [
			"header button",
			"section.pane.chat .chat-head button",
			"section.pane.chat .composer textarea",
			"section.pane.chat .composer button.send",
			...extra,
		]) {
			const controls = await page.locator(`${selector}:visible`).all();
			assert.ok(controls.length > 0, `${selector} is on the page`);
			for (const c of controls) {
				const b = await c.boundingBox();
				assert.ok(b, `${selector} has a box`);
				// Half a pixel for fractional layout.
				if (
					b.x < insets.left - 0.5 ||
					b.y < insets.top - 0.5 ||
					b.x + b.width > width - insets.right + 0.5 ||
					b.y + b.height > height - insets.bottom + 0.5
				)
					outside.push(
						`${selector} "${await c.textContent()}" at ${JSON.stringify(b)}`,
					);
			}
		}
		assert.deepEqual(outside, [], "controls outside the safe area");
		await sleep(100);
		assert.deepEqual(errors, []);
	} finally {
		await cdp.detach();
	}
}

test("on a phone the header's buttons and the open chat's controls stay inside the top and bottom safe areas [FOX-137 AC5]", () =>
	controlsInSafeArea(
		{ width: 390, height: 844 },
		{ top: 47, right: 0, bottom: 34, left: 0 },
	));

test("on a phone held sideways they stay inside the left and right safe areas too [FOX-137 AC5]", () =>
	controlsInSafeArea(
		{ width: 844, height: 390 },
		{ top: 0, right: 47, bottom: 21, left: 47 },
		// Two columns here: the session list is at the left edge.
		['nav.sessions button:text-is("+ New chat")'],
	));
