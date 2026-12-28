/**
 * FOX-282 end to end: /admin/ws takes a browser's connection only from the
 * hub's own page. One hub with the web build, a NOVA runner with the fake
 * claude that stays online, so the hub has state to push to whoever connects,
 * and a DeviceClient to set sessions up (`fixtures/repo-world.ts`).
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { WebSocket as PageSocket } from "playwright";
import WebSocket from "ws";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket } from "../src/paths.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import { closeBrowser, openAdmin, pairInPage } from "./fixtures/browser.ts";
import {
	type RepoWorld,
	repoAdded,
	repoDevice,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { waitFor } from "./fixtures/util.ts";

const OPTS = { timeout: 60_000 };
const APP = { name: "demo-app", path: "work/demo-app" };

let w: RepoWorld;
let device: DeviceClient;

before(async () => {
	await repoSetup("fox-e2e-ws-origin-", { web: true });
	w = await repoWorld({ clone: [APP.path] });
	await repoAdded(w, { ...APP, url: w.up });
	await repoRunner(w);
	device = await repoDevice(w);
});

after(async () => {
	await closeBrowser();
	await repoTeardown();
});

/** The hub's /admin/ws address. */
const wsUrl = () => `${w.http.replace(/^http:/, "ws:")}/admin/ws`;

interface Attempt {
	opened: boolean;
	/** The HTTP status of a refused upgrade. */
	status?: number;
	/** The `t` of every frame the hub sent. */
	frames: string[];
}

/** Tries /admin/ws with these headers; an opened socket is cut after its first frame. */
async function attempt(headers: Record<string, string>): Promise<Attempt> {
	const got: Attempt = { opened: false, frames: [] };
	const ws = new WebSocket(wsUrl(), {
		headers,
		handshakeTimeout: 5000,
	});
	ws.on("message", (d) => got.frames.push(String(JSON.parse(String(d)).t)));
	try {
		await new Promise<void>((resolve, reject) => {
			ws.once("open", () => {
				got.opened = true;
				resolve();
			});
			ws.once("unexpected-response", (_q, res) => {
				got.status = res.statusCode;
				resolve();
			});
			// Stays on: cutting a socket that never opened emits an error too.
			ws.on("error", reject);
		});
		if (got.opened)
			await waitFor(() => got.frames.length > 0, "the first frame", 5000);
	} finally {
		ws.terminate();
	}
	return got;
}

const REFUSED: Attempt = { opened: false, status: 403, frames: [] };

for (const [what, origin] of [
	["another site", "https://evil.example"],
	["the hub's host name on another port", "http://127.0.0.1:1"],
	["a sandboxed page (Origin null)", "null"],
] as const)
	test(
		`the owner's login used from ${what}: /admin/ws answers 403, no connection opens and no frame arrives [FOX-282 AC1]`,
		OPTS,
		async () => {
			assert.equal(w.relay.runnerState("nova").online, true, "NOVA online");
			assert.deepEqual(
				await attempt({ ...(await ownerHeaders()), Origin: origin }),
				REFUSED,
				`Origin ${origin} must be refused`,
			);
		},
	);

test(
	"without an Origin /admin/ws still wants the owner's JWT: with it the connection opens and gets the hub's state, without it 401 (FOX-282)",
	OPTS,
	async () => {
		const owner = await attempt(await ownerHeaders());
		assert.equal(owner.opened, true, `opened, not HTTP ${owner.status}`);
		assert.ok(owner.frames.length > 0, "the hub sent its state");
		assert.deepEqual(await attempt({}), {
			opened: false,
			status: 401,
			frames: [],
		});
	},
);

test(
	"the hub's own https page behind the tunnel, which reaches the hub over plain http, still connects (FOX-282)",
	OPTS,
	async () => {
		const own = await attempt({
			...(await ownerHeaders()),
			Host: "hub.example",
			Origin: "https://hub.example",
		});
		assert.equal(own.opened, true, `opened, not HTTP ${own.status}`);
		assert.ok(own.frames.length > 0, "the hub sent its state");
	},
);

test(
	"the owner's page in Chromium connects to /admin/ws, shows NOVA online and shows a session's new messages as they come [FOX-282 AC2]",
	OPTS,
	async () => {
		const { context, page, errors } = await openAdmin(w.http, ownerHeaders);
		try {
			await pairInPage(page, controlSocket(w.paths), "Playwright FOX-282");
			await page.locator("nav.tabs").waitFor({ state: "visible" });
			const sockets: PageSocket[] = [];
			page.on("websocket", (ws) => sockets.push(ws));
			await page.reload();
			await page
				.locator("fox-runner-status")
				.getByText("NOVA online")
				.waitFor({ timeout: 10_000 });

			const { sessionId } = await device.request<
				{ sessionId: string },
				"session.create"
			>("session.create", {
				cwd: join(w.home, APP.path),
				prompt: "first message",
			});
			await page.evaluate((id) => {
				location.hash = `#/chat/${id}`;
			}, sessionId);
			const answer = (text: string) =>
				page
					.locator("fox-app main > fox-chat section.pane.chat .items")
					.locator(".msg.assistant")
					.filter({ hasText: text })
					.waitFor({ timeout: 10_000 });
			await answer("echo: first message");
			// The chat is open: what comes now can only be pushed.
			await device.request("session.send", {
				sessionId,
				text: "second message",
			});
			await answer("echo: second message");

			await waitFor(() => sockets.length > 0, "the page's socket", 5000);
			assert.deepEqual(
				sockets.map((s) => [s.url(), s.isClosed()]),
				[[wsUrl(), false]],
				"one connection, still open",
			);
			assert.deepEqual(errors, [], "no console errors");
		} finally {
			await context.close();
		}
	},
);
