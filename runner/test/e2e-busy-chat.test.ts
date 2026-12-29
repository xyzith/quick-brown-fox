/**
 * FOX-84 end to end in the 對話 tab (headless Chromium): clicks on 收掉 while
 * its signed command is out send nothing more. One FOX-68 world for the file
 * (fixtures/finish-world.ts) with only NOVA up, the page paired with it,
 * the device setting sessions up; the command is held on a proxy in front
 * of the page's /admin/ws (fixtures/busy.ts).
 */
import assert from "node:assert/strict";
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
	assertBusy,
	holdSocket,
	lookHelpers,
	type SocketHold,
} from "./fixtures/busy.ts";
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
let sock: SocketHold | undefined;

before(async () => {
	await finishSetup("fox-e2e-busy-chat-", { web: true });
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
			"Playwright FOX-84",
		);
		await lookHelpers(admin.page);
		sock = await holdSocket(admin.page);
		// Again, so the page's socket goes through the proxy.
		await admin.page.reload();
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
const btest = (
	name: string,
	fn: (page: Page, sock: SocketHold) => Promise<void>,
) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin && sock, "the page paired in before()");
		await admin.refreshHeaders();
		try {
			await fn(admin.page, sock);
		} finally {
			sock.release();
		}
		await sleep(100);
		assert.deepEqual(admin.errors, []);
	});

const dev = () => d as DeviceClient;
const history = async (sessionId: string) =>
	(
		await dev().request<SessionHistory, "session.history">("session.history", {
			sessionId,
			fromSeq: 0,
		})
	).events.map((e) => e.event as Record<string, unknown>);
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
	>("session.create", { cwd: (w as FinishWorld).clones.nova, prompt });
	await waitFor(
		async () => (await history(sessionId)).some((e) => e.type === "result"),
		"first result",
	);
	return sessionId;
}
const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const pane = (page: Page) => chat(page).locator("section.pane.chat");
const head = (page: Page) => pane(page).locator(".chat-head");
const headButton = (page: Page, name: string) =>
	head(page).getByRole("button", { name, exact: true });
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
describe("the chat's Close while its command is out (FOX-84)", () => {
	btest(
		"clicks on 收掉 while session.close is out: the runner gets one [FOX-84 AC4]",
		async (page, sock) => {
			const id = await create("FOX-84 收掉連點");
			await openSession(page, id);
			const close = headButton(page, "Close");
			await close.waitFor();
			sock.hold("session.close");
			const before = sock.count("session.close");
			const look = await close.evaluate((b) => {
				for (let i = 0; i < 3; i++) (b as HTMLButtonElement).click();
				return (window.foxLook as NonNullable<typeof window.foxLook>)(b);
			});
			await sleep(500);
			assert.equal(sock.count("session.close") - before, 1);
			sock.release("session.close");
			await waitFor(async () => (await info(id))?.running === false, "closed");
			await sleep(300);
			assert.equal(sock.count("session.close") - before, 1, "still one");
			assertBusy(look, "Close");
		},
	);
});
