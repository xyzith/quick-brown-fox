/**
 * FOX-84 end to end in the 對話 tab (headless Chromium): the chat's action
 * buttons that send a signed command (收掉, 確認封存, 中斷, 撤回, the list's
 * 全部封存 confirm and the 全部關閉 review's 確認關閉) are busy from the
 * click until the runner answers, then come back or are redrawn; a second
 * click meanwhile sends nothing. One FOX-68 world for the file
 * (fixtures/finish-world.ts) with only NOVA up, the page paired with it,
 * the device setting sessions up; the commands are held on a proxy in
 * front of the page's /admin/ws (fixtures/busy.ts).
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
	busyButtons,
	clickAndLook,
	holdSocket,
	lookHelpers,
	lookOf,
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
/** A session that ran one turn and was closed (已結束). */
async function ended(prompt: string) {
	const id = await create(prompt);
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
	return id;
}

const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const pane = (page: Page) => chat(page).locator("section.pane.chat");
const items = (page: Page) => pane(page).locator(".items");
const box = (page: Page) => pane(page).locator(".composer textarea");
const head = (page: Page) => pane(page).locator(".chat-head");
const headButton = (page: Page, name: string) =>
	head(page).getByRole("button", { name, exact: true });
const interruptButton = (page: Page) =>
	pane(page).locator(".busy button.interrupt");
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
/** Type into the open session's box and press 送出. */
async function say(page: Page, text: string) {
	await box(page).fill(text);
	await pane(page).getByRole("button", { name: "Send" }).click();
	await waitFor(async () => (await box(page).inputValue()) === "", "sent");
}

describe("the chat's action buttons while their command is out (FOX-84)", () => {
	btest(
		"收掉 on a live session: busy until the runner answers, then the head is redrawn (收掉 gone, nothing busy) [FOX-84 AC6]",
		async (page, sock) => {
			const id = await create("FOX-84 收掉");
			await openSession(page, id);
			const close = headButton(page, "Close");
			await close.waitFor();
			sock.hold("session.close");
			assertBusy(await clickAndLook(close), "Close");
			await sleep(300);
			assertBusy(await lookOf(close), "Close");
			sock.release("session.close");
			await waitFor(async () => (await info(id))?.running === false, "closed");
			await waitFor(
				async () => !(await close.isVisible()),
				"收掉 hidden on an ended session",
			);
			// The head may hide it before the list reload the close waits for ends.
			await waitFor(
				async () => (await busyButtons(pane(page)).count()) === 0,
				"nothing busy once the close and its reload are done",
			);
		},
	);

	btest(
		"確認封存 on an ended session: busy until the runner answers, then the head offers 取消封存 [FOX-84 AC6]",
		async (page, sock) => {
			const id = await ended("FOX-84 封存");
			await openSession(page, id);
			await headButton(page, "Archive").click();
			// By text, hidden or not: the old code hid it on the click.
			const yes = head(page).locator("button", {
				hasText: /^Confirm archive$/,
			});
			await yes.waitFor();
			sock.hold("session.archive");
			assertBusy(await clickAndLook(yes), "Confirm archive");
			await sleep(300);
			assertBusy(await lookOf(yes), "Confirm archive");
			sock.release("session.archive");
			await headButton(page, "Unarchive").waitFor();
			assert.equal((await info(id))?.archived, true);
			assert.equal(await busyButtons(pane(page)).count(), 0);
		},
	);

	btest(
		"中斷 a turn in flight: busy until the runner answers, then the turn shows 已中斷 and nothing is busy [FOX-84 AC6]",
		async (page, sock) => {
			const id = await create("FOX-84 中斷");
			await openSession(page, id);
			await say(page, "SLEEP 30000");
			await interruptButton(page).waitFor({ state: "visible" });
			sock.hold("session.interrupt");
			assertBusy(await clickAndLook(interruptButton(page)), "Interrupt");
			await sleep(300);
			assertBusy(await lookOf(interruptButton(page)), "Interrupt");
			sock.release("session.interrupt");
			await items(page).locator(".result.interrupted").waitFor();
			assert.equal(await busyButtons(pane(page)).count(), 0);
		},
	);

	btest(
		"撤回 a message claude has not read: busy until the runner answers, then the message is back in the box [FOX-84 AC6]",
		async (page, sock) => {
			const id = await create("FOX-84 撤回");
			await openSession(page, id);
			await say(page, "SLEEP 4000");
			await interruptButton(page).waitFor({ state: "visible" });
			await say(page, "FOX-84 撤回這句");
			const mine = items(page)
				.locator(".msg.user.pending")
				.filter({ hasText: "FOX-84 撤回這句" });
			const withdraw = mine.getByRole("button", { name: "Withdraw" });
			await waitFor(
				async () =>
					(await withdraw.count()) === 1 && !(await withdraw.isDisabled()),
				"撤回 on once the runner took the message",
			);
			sock.hold("session.withdraw");
			assertBusy(await clickAndLook(withdraw), "Withdraw");
			await sleep(300);
			assertBusy(await lookOf(withdraw), "Withdraw");
			sock.release("session.withdraw");
			await mine.waitFor({ state: "detached" });
			assert.equal(await box(page).inputValue(), "FOX-84 撤回這句");
			assert.equal(await busyButtons(pane(page)).count(), 0);
		},
	);

	btest(
		"全部封存… then 確認封存 N 個: busy until the archives are answered, then the list is redrawn [FOX-84 AC6]",
		async (page, sock) => {
			const a = await ended("FOX-84 全部封存一");
			const b = await ended("FOX-84 全部封存二");
			await toChatTab(page);
			const ended_ = chat(page).locator(
				'section.session-section[data-section="ended"]',
			);
			await ended_.locator(`button.session[data-session="${a}"]`).waitFor();
			await ended_.getByRole("button", { name: "Archive all…" }).click();
			const yes = ended_.locator("fox-confirm.bulk button.danger");
			await yes.waitFor();
			sock.hold("session.archive");
			assertBusy(
				await clickAndLook(
					yes,
					'fox-app main > fox-chat section.session-section[data-section="ended"] fox-confirm.bulk button.danger',
				),
				/^Archive \d+$/,
			);
			await sleep(300);
			assertBusy(await lookOf(yes), /^Archive \d+$/);
			sock.release("session.archive");
			await waitFor(
				async () =>
					(await info(a))?.archived === true &&
					(await info(b))?.archived === true,
				"both archived",
			);
			await waitFor(
				async () => (await busyButtons(chat(page)).count()) === 0,
				"nothing busy",
			);
		},
	);

	btest(
		"全部關閉… then 確認關閉 N 個: busy until the closes are answered, then the review shows the results [FOX-84 AC6]",
		async (page, sock) => {
			const a = await create("FOX-84 全部關閉一");
			const b = await create("FOX-84 全部關閉二");
			await toChatTab(page);
			await page
				.locator("nav.sessions")
				.getByRole("button", { name: "Close all…" })
				.click();
			const review = page.locator("fox-app main fox-close-review");
			const go = review.getByRole("button", { name: /^Close \d+$/ });
			await go.waitFor();
			sock.hold("session.close");
			assertBusy(
				await clickAndLook(go, "fox-app main fox-close-review button.primary"),
				/^Close \d+$/,
			);
			await sleep(300);
			assertBusy(await lookOf(review.locator("button.primary")), /^Close \d+$/);
			sock.release("session.close");
			await review
				.getByText('Closed "FOX-84 全部關閉一"', { exact: true })
				.waitFor();
			await review
				.getByText('Closed "FOX-84 全部關閉二"', { exact: true })
				.waitFor();
			assert.equal((await info(a))?.running, false);
			assert.equal((await info(b))?.running, false);
			assert.equal(await busyButtons(review).count(), 0);
			await review.getByRole("button", { name: "Done" }).click();
			await review.waitFor({ state: "detached" });
		},
	);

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
