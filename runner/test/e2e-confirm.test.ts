/**
 * FOX-91 end to end in headless Chromium: the two-step confirm (press once,
 * then confirm / cancel) on the chat's 封存, the session list's 全部封存…,
 * the Runner tab's 撤銷 and the ticket detail's 取消工單: what it shows,
 * that only the confirm sends (once, busy until answered), that Esc or the
 * focus leaving the two buttons takes it back, and the keyboard. One FOX-68
 * world for the file (fixtures/finish-world.ts) with only NOVA up, the page
 * paired with it, the device setting sessions up; signed commands go
 * through a proxy on the page's /admin/ws (fixtures/busy.ts), HTTP calls
 * are watched or answered by the test (fixtures/confirm.ts).
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { SessionHistory, SessionInfo } from "@fox/shared";
import type { Locator, Page } from "playwright";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket } from "../src/paths.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import {
	type AdminPage,
	closeBrowser,
	launchBrowser,
	openAdmin,
	pairInPage,
	runnerDetails,
} from "./fixtures/browser.ts";
import {
	assertBusy,
	clickAndLook,
	holdSocket,
	lookHelpers,
	lookOf,
	type SocketHold,
} from "./fixtures/busy.ts";
import {
	countConfirmDialogs,
	countEvents,
	focusedButton,
	isDanger,
	watchApi,
} from "./fixtures/confirm.ts";
import {
	type FinishWorld,
	finishDevice,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { autoStart } from "./fixtures/reassign.ts";
import { button, openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

let w: FinishWorld | undefined;
let d: DeviceClient | undefined;
let admin: (AdminPage & { refreshHeaders(): Promise<void> }) | undefined;
let sock: SocketHold | undefined;

before(async () => {
	await finishSetup("fox-e2e-confirm-", { web: true });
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
			"Playwright FOX-91",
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

const world = () => w as FinishWorld;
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
	>("session.create", { cwd: world().clones.nova, prompt });
	await waitFor(
		async () => (await history(sessionId)).some((e) => e.type === "result"),
		"first result",
	);
	return sessionId;
}
/** Closes a session whose turn ended; resolves once it is 已結束. */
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
/** A session that ran one turn and was closed (已結束). */
async function ended(prompt: string) {
	const id = await create(prompt);
	await end(id);
	return id;
}

const tab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true });
/** A shown button in `scope` by its exact text (hidden ones do not count). */
const shown = (scope: Locator, name: string) =>
	scope.getByRole("button", { name, exact: true });
const isShown = async (scope: Locator, name: string) =>
	(await shown(scope, name).count()) === 1;

/**
 * The confirm state as the user sees it: `yes` (danger) and `no` shown,
 * `trigger` gone.
 */
async function assertAsking(
	scope: Locator,
	trigger: string,
	yes: string | RegExp,
	no: string,
) {
	const y =
		typeof yes === "string"
			? shown(scope, yes)
			: scope.getByRole("button", { name: yes });
	await y.waitFor({ timeout: 5000 });
	assert.equal(await y.count(), 1, `one 「${yes}」 button`);
	assert.equal(await isDanger(y), true, `「${yes}」 has the danger variant`);
	assert.ok(await isShown(scope, no), `「${no}」 shown`);
	assert.equal(await isShown(scope, trigger), false, `「${trigger}」 gone`);
}
/** Back to the trigger alone: no confirm / cancel shown. */
async function assertBack(
	scope: Locator,
	trigger: string,
	yes: string | RegExp,
	no: string,
) {
	await waitFor(() => isShown(scope, trigger), `「${trigger}」 back`);
	const y =
		typeof yes === "string"
			? shown(scope, yes)
			: scope.getByRole("button", { name: yes });
	assert.equal(await y.count(), 0, `「${yes}」 gone`);
	assert.equal(await isShown(scope, no), false, `「${no}」 gone`);
}

// ---- the chat's 封存 ----

const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const pane = (page: Page) => chat(page).locator("section.pane.chat");
const head = (page: Page) => pane(page).locator(".chat-head");
async function toChatTab(page: Page) {
	await tab(page, "Chat").click();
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
	await shown(head(page), "Archive").waitFor();
}

describe("the chat's 封存 asks first (FOX-91)", () => {
	btest(
		"封存 shows 確認封存 (danger) and 取消; 取消 returns to 封存 and sends nothing [FOX-91 AC1]",
		async (page, sock) => {
			const id = await ended("FOX-91 AC1 封存");
			await openSession(page, id);
			const before = sock.count("session.archive");
			await shown(head(page), "Archive").click();
			await assertAsking(head(page), "Archive", "Confirm archive", "Cancel");
			await shown(head(page), "Cancel").click();
			await assertBack(head(page), "Archive", "Confirm archive", "Cancel");
			await sleep(300);
			assert.equal(sock.count("session.archive") - before, 0);
			assert.equal((await info(id))?.archived ?? false, false);
		},
	);

	btest(
		"a double click or a held Enter on 封存 stops at 確認封存 and sends nothing [FOX-91 AC4]",
		async (page, sock) => {
			const id = await ended("FOX-91 AC4 封存 double");
			await openSession(page, id);
			const before = sock.count("session.archive");
			await shown(head(page), "Archive").dblclick();
			await assertAsking(head(page), "Archive", "Confirm archive", "Cancel");
			await shown(head(page), "Cancel").click();
			await assertBack(head(page), "Archive", "Confirm archive", "Cancel");
			await shown(head(page), "Archive").focus();
			await page.keyboard.down("Enter");
			await page.keyboard.down("Enter"); // a repeat: already down
			await page.keyboard.down("Enter");
			await page.keyboard.up("Enter");
			await assertAsking(head(page), "Archive", "Confirm archive", "Cancel");
			await sleep(300);
			assert.equal(sock.count("session.archive") - before, 0);
			assert.equal((await info(id))?.archived ?? false, false);
		},
	);

	btest(
		"確認封存 sends one session.archive and stays busy until the runner answers [FOX-91 AC2]",
		async (page, sock) => {
			const id = await ended("FOX-91 AC2 封存");
			await openSession(page, id);
			await shown(head(page), "Archive").click();
			const yes = shown(head(page), "Confirm archive");
			await yes.waitFor();
			sock.hold("session.archive");
			const before = sock.count("session.archive");
			assertBusy(await clickAndLook(yes), "Confirm archive");
			// More clicks while it is out send nothing more.
			await yes.evaluate((b) => {
				for (let i = 0; i < 3; i++) (b as HTMLButtonElement).click();
			});
			await sleep(300);
			assertBusy(await lookOf(yes), "Confirm archive");
			assert.equal(sock.count("session.archive") - before, 1);
			sock.release("session.archive");
			await shown(head(page), "Unarchive").waitFor();
			assert.equal((await info(id))?.archived, true);
			await sleep(300);
			assert.equal(sock.count("session.archive") - before, 1, "still one");
		},
	);

	btest(
		"Esc, or a click elsewhere, while 確認封存 is shown: back to 封存, nothing sent [FOX-91 AC5]",
		async (page, sock) => {
			const id = await ended("FOX-91 AC5 封存");
			await openSession(page, id);
			const before = sock.count("session.archive");
			await shown(head(page), "Archive").click();
			await assertAsking(head(page), "Archive", "Confirm archive", "Cancel");
			await page.keyboard.press("Escape");
			await assertBack(head(page), "Archive", "Confirm archive", "Cancel");
			await shown(head(page), "Archive").click();
			await assertAsking(head(page), "Archive", "Confirm archive", "Cancel");
			// The session's title in the head: not a button, not focusable.
			await head(page).locator("strong").first().click();
			await assertBack(head(page), "Archive", "Confirm archive", "Cancel");
			await sleep(300);
			assert.equal(sock.count("session.archive") - before, 0);
			assert.equal((await info(id))?.archived ?? false, false);
		},
	);

	btest(
		"keyboard: Enter on 封存 focuses 確認封存, Tab reaches 取消 and keeps the state, Space on 取消 returns the focus to 封存; Space on 確認封存 archives once [FOX-91 AC6]",
		async (page, sock) => {
			const id = await ended("FOX-91 AC6 封存");
			await openSession(page, id);
			const before = sock.count("session.archive");
			await shown(head(page), "Archive").focus();
			await page.keyboard.press("Enter");
			await assertAsking(head(page), "Archive", "Confirm archive", "Cancel");
			assert.deepEqual(await focusedButton(page), {
				tag: "button",
				text: "Confirm archive",
				danger: true,
			});
			await page.keyboard.press("Tab");
			assert.equal((await focusedButton(page))?.text, "Cancel");
			await assertAsking(head(page), "Archive", "Confirm archive", "Cancel");
			await page.keyboard.press("Space");
			await assertBack(head(page), "Archive", "Confirm archive", "Cancel");
			assert.equal(
				(await focusedButton(page))?.text,
				"Archive",
				"focus on 封存 again",
			);
			assert.equal(sock.count("session.archive") - before, 0);
			// Space on the trigger, then on the confirm.
			await page.keyboard.press("Space");
			await assertAsking(head(page), "Archive", "Confirm archive", "Cancel");
			assert.equal((await focusedButton(page))?.text, "Confirm archive");
			await page.keyboard.press("Space");
			await shown(head(page), "Unarchive").waitFor();
			assert.equal(sock.count("session.archive") - before, 1);
			assert.equal((await info(id))?.archived, true);
		},
	);
});

// ---- the session list's 全部封存… ----

const endedSection = (page: Page) =>
	chat(page).locator('section.session-section[data-section="ended"]');
const endedRows = (page: Page) =>
	endedSection(page).locator("button.session").count();

describe("the session list's 全部封存… asks first (FOX-91)", () => {
	btest(
		"全部封存… shows 確認封存 N 個 (danger) and 取消, N follows the list while asking; 確認 fires one fox-session-archive-all [FOX-91 AC3]",
		async (page, sock) => {
			const a = await ended("FOX-91 AC3 一");
			const b = await ended("FOX-91 AC3 二");
			// Still running when the list asks; ends while it asks.
			const c = await create("FOX-91 AC3 三");
			await toChatTab(page);
			const sec = endedSection(page);
			await sec.locator(`button.session[data-session="${b}"]`).waitFor();
			await sec.locator(`button.session[data-session="${a}"]`).waitFor();
			// Settled: the heading's count is the rows shown (plain sessions, no workers).
			await waitFor(
				async () =>
					(await sec.locator(".section-head h3").textContent())?.includes(
						`(${await endedRows(page)})`,
					) ?? false,
				"the ended section settled",
			);
			const n = await endedRows(page);
			assert.ok(n >= 2, `${n} ended rows`);
			const events = await countEvents(page, "fox-session-archive-all");
			const before = sock.count("session.archive");
			// 取消 first: nothing fired.
			await shown(sec, "Archive all…").click();
			await assertAsking(sec, "Archive all…", `Archive ${n}`, "Cancel");
			await shown(sec, "Cancel").click();
			await assertBack(sec, "Archive all…", /^Archive \d+$/, "Cancel");
			assert.equal(await events(), 0);
			// Again; one more session ends meanwhile.
			await shown(sec, "Archive all…").click();
			await assertAsking(sec, "Archive all…", `Archive ${n}`, "Cancel");
			await end(c);
			await sec.locator(`button.session[data-session="${c}"]`).waitFor();
			await shown(sec, `Archive ${n + 1}`).waitFor({ timeout: 10_000 });
			await assertAsking(sec, "Archive all…", `Archive ${n + 1}`, "Cancel");
			await shown(sec, `Archive ${n + 1}`).click();
			// The page archives one by one; ended sessions earlier tests left
			// may come after a, b and c, so wait for every request.
			await waitFor(
				async () => sock.count("session.archive") - before >= n + 1,
				"n + 1 session.archive sent",
			);
			await waitFor(
				async () =>
					(await info(a))?.archived === true &&
					(await info(b))?.archived === true &&
					(await info(c))?.archived === true,
				"all archived",
			);
			assert.equal(await events(), 1, "one fox-session-archive-all");
			// None more after a while.
			await sleep(300);
			assert.equal(sock.count("session.archive") - before, n + 1);
		},
	);

	btest(
		"a click elsewhere, or Tab out of the two buttons, while 確認封存 N 個 is shown: back to 全部封存…, nothing sent [FOX-91 AC5]",
		async (page, sock) => {
			const a = await ended("FOX-91 AC5 全部封存");
			await toChatTab(page);
			const sec = endedSection(page);
			await sec.locator(`button.session[data-session="${a}"]`).waitFor();
			const events = await countEvents(page, "fox-session-archive-all");
			const before = sock.count("session.archive");
			const yes = /^Archive \d+$/;
			await shown(sec, "Archive all…").click();
			await assertAsking(sec, "Archive all…", yes, "Cancel");
			// The section's heading text: not focusable.
			await sec.locator(".section-head h3").click();
			await assertBack(sec, "Archive all…", yes, "Cancel");
			// Tab out: from the confirm to 取消 (still asking), then past it.
			await shown(sec, "Archive all…").click();
			await assertAsking(sec, "Archive all…", yes, "Cancel");
			await sec.getByRole("button", { name: yes }).focus();
			await page.keyboard.press("Tab");
			assert.equal((await focusedButton(page))?.text, "Cancel");
			await assertAsking(sec, "Archive all…", yes, "Cancel");
			await page.keyboard.press("Tab");
			await assertBack(sec, "Archive all…", yes, "Cancel");
			await sleep(300);
			assert.equal(await events(), 0);
			assert.equal(sock.count("session.archive") - before, 0);
			assert.equal((await info(a))?.archived ?? false, false);
		},
	);
});

// ---- the Runner tab's 撤銷 ----

const runnersTab = (page: Page) => page.locator("fox-app main fox-runners");
const novaCard = (page: Page) =>
	runnersTab(page).locator('article.runner-card[data-runner="nova"]');
/** NOVA's Details dialog, where Revoke is since FOX-165. */
const novaRow = (page: Page) => novaCard(page).locator("dialog.runner-dialog");
const REVOKE = /\/admin\/api\/runners\/[^/]+$/;

/** The Runner tab with NOVA's Details dialog open. */
async function toRunnerTab(page: Page) {
	await tab(page, "Runners").click();
	await runnerDetails(novaCard(page));
	await shown(novaRow(page), "Revoke").waitFor();
}
/** Closes the dialog by its x (the modal makes the rest of the page inert). */
const closeDetails = (page: Page) =>
	novaRow(page).getByRole("button", { name: "Close", exact: true }).click();

describe("the Runner tab's 撤銷 asks first (FOX-91)", () => {
	btest(
		"撤銷 shows Revoke (danger) and Cancel, no confirm() dialog; Cancel sends nothing, Revoke sends one DELETE [FOX-91 AC4]",
		async (page) => {
			await toRunnerTab(page);
			const dialogs = await countConfirmDialogs(page);
			// Answered here: the runner stays paired for the other tests.
			const del = await watchApi(page, "DELETE", REVOKE, { ok: true });
			try {
				const row = novaRow(page);
				await shown(row, "Revoke").click();
				await assertAsking(row, "Revoke", "Confirm revoke", "Cancel");
				await shown(row, "Cancel").click();
				await assertBack(row, "Revoke", "Confirm revoke", "Cancel");
				await sleep(300);
				assert.deepEqual(del.seen, [], "Cancel sends nothing");
				await shown(row, "Revoke").click();
				await assertAsking(row, "Revoke", "Confirm revoke", "Cancel");
				await shown(row, "Confirm revoke").click();
				await waitFor(() => del.seen.length >= 1, "the DELETE went out");
				await sleep(300);
				assert.equal(del.seen.length, 1, del.seen.join(", "));
				assert.equal(await dialogs(), 0, "no confirm() dialog");
				await closeDetails(page);
			} finally {
				await del.stop();
			}
		},
	);

	btest(
		"Esc while Revoke is shown: back to 撤銷, nothing sent [FOX-91 AC5]",
		async (page) => {
			await toRunnerTab(page);
			const del = await watchApi(page, "DELETE", REVOKE, { ok: true });
			try {
				const row = novaRow(page);
				await shown(row, "Revoke").click();
				await assertAsking(row, "Revoke", "Confirm revoke", "Cancel");
				await page.keyboard.press("Escape");
				await assertBack(row, "Revoke", "Confirm revoke", "Cancel");
				// The Esc went to the confirm, not the dialog (FOX-165).
				assert.equal(await row.isVisible(), true, "the dialog stays open");
				// A click on the dialog's heading: the focus leaves the two
				// buttons (the tab's own heading is inert behind the modal).
				await shown(row, "Revoke").click();
				await assertAsking(row, "Revoke", "Confirm revoke", "Cancel");
				await row.locator(".runner-head strong").click();
				await assertBack(row, "Revoke", "Confirm revoke", "Cancel");
				await sleep(300);
				assert.deepEqual(del.seen, []);
				await closeDetails(page);
			} finally {
				await del.stop();
			}
		},
	);

	btest(
		"keyboard: Space on 撤銷 focuses Revoke, Tab to Cancel, Enter returns the focus to 撤銷; Enter on Revoke sends one DELETE [FOX-91 AC6]",
		async (page) => {
			await toRunnerTab(page);
			const del = await watchApi(page, "DELETE", REVOKE, { ok: true });
			try {
				const row = novaRow(page);
				await shown(row, "Revoke").focus();
				await page.keyboard.press("Space");
				await assertAsking(row, "Revoke", "Confirm revoke", "Cancel");
				assert.deepEqual(await focusedButton(page), {
					tag: "button",
					text: "Confirm revoke",
					danger: true,
				});
				await page.keyboard.press("Tab");
				assert.equal((await focusedButton(page))?.text, "Cancel");
				await page.keyboard.press("Enter");
				await assertBack(row, "Revoke", "Confirm revoke", "Cancel");
				assert.equal((await focusedButton(page))?.text, "Revoke");
				assert.deepEqual(del.seen, []);
				await page.keyboard.press("Enter");
				await assertAsking(row, "Revoke", "Confirm revoke", "Cancel");
				assert.equal((await focusedButton(page))?.text, "Confirm revoke");
				await page.keyboard.press("Enter");
				await waitFor(() => del.seen.length >= 1, "the DELETE went out");
				await sleep(300);
				assert.equal(del.seen.length, 1, del.seen.join(", "));
				await closeDetails(page);
			} finally {
				await del.stop();
			}
		},
	);
});

// ---- the ticket detail's 取消工單 ----

const STATUS = /\/admin\/api\/tickets\/\d+\/status$/;
/** A draft ticket, its detail open with 取消工單 shown. */
async function draftOpen(page: Page, title: string) {
	const t = world().tickets.create(
		{
			title,
			repo: "fox",
			story: `身為擁有者，我想要 ${title}。`,
			acceptance: [`Given ${title}, When 看, Then 有`],
		},
		"user",
	);
	await openTicket(page, t.id);
	await button(ticketDetail(page), "Cancel ticket").waitFor();
	return t.id;
}

describe("the ticket detail's 取消工單 asks first (FOX-91)", () => {
	btest(
		"取消工單 shows Cancel ticket (danger) and Keep; Keep sends nothing, Cancel ticket sends one status move and the ticket is cancelled [FOX-91 AC4]",
		async (page) => {
			const id = await draftOpen(page, "FOX-91 AC4 取消工單");
			const post = await watchApi(page, "POST", STATUS);
			try {
				const det = ticketDetail(page);
				await shown(det, "Cancel ticket").click();
				await assertAsking(det, "Cancel ticket", "Confirm cancel", "Keep");
				await shown(det, "Keep").click();
				await assertBack(det, "Cancel ticket", "Confirm cancel", "Keep");
				await sleep(300);
				assert.deepEqual(post.seen, [], "Keep sends nothing");
				assert.equal(finishTicket(world(), id).status, "draft");
				await shown(det, "Cancel ticket").click();
				await assertAsking(det, "Cancel ticket", "Confirm cancel", "Keep");
				await shown(det, "Confirm cancel").click();
				await waitFor(
					() => finishTicket(world(), id).status === "cancelled",
					"cancelled",
				);
				await sleep(300);
				assert.equal(post.seen.length, 1, post.seen.join(", "));
			} finally {
				await post.stop();
			}
		},
	);

	btest(
		"Esc, or a click elsewhere, while Cancel ticket is shown: back to 取消工單, nothing sent [FOX-91 AC5]",
		async (page) => {
			const id = await draftOpen(page, "FOX-91 AC5 取消工單");
			const post = await watchApi(page, "POST", STATUS);
			try {
				const det = ticketDetail(page);
				await shown(det, "Cancel ticket").click();
				await assertAsking(det, "Cancel ticket", "Confirm cancel", "Keep");
				await page.keyboard.press("Escape");
				await assertBack(det, "Cancel ticket", "Confirm cancel", "Keep");
				await shown(det, "Cancel ticket").click();
				await assertAsking(det, "Cancel ticket", "Confirm cancel", "Keep");
				// The ticket's title line: not focusable.
				await det.locator(".chat-head strong").first().click();
				await assertBack(det, "Cancel ticket", "Confirm cancel", "Keep");
				await sleep(300);
				assert.deepEqual(post.seen, []);
				assert.equal(finishTicket(world(), id).status, "draft");
			} finally {
				await post.stop();
			}
		},
	);

	btest(
		"keyboard: Enter on 取消工單 focuses Cancel ticket, Tab to Keep, Enter returns the focus to 取消工單; Space on Cancel ticket cancels it once [FOX-91 AC6]",
		async (page) => {
			const id = await draftOpen(page, "FOX-91 AC6 取消工單");
			const post = await watchApi(page, "POST", STATUS);
			try {
				const det = ticketDetail(page);
				await shown(det, "Cancel ticket").focus();
				await page.keyboard.press("Enter");
				await assertAsking(det, "Cancel ticket", "Confirm cancel", "Keep");
				assert.deepEqual(await focusedButton(page), {
					tag: "button",
					text: "Confirm cancel",
					danger: true,
				});
				await page.keyboard.press("Tab");
				assert.equal((await focusedButton(page))?.text, "Keep");
				await page.keyboard.press("Enter");
				await assertBack(det, "Cancel ticket", "Confirm cancel", "Keep");
				assert.equal((await focusedButton(page))?.text, "Cancel ticket");
				assert.deepEqual(post.seen, []);
				await page.keyboard.press("Space");
				await assertAsking(det, "Cancel ticket", "Confirm cancel", "Keep");
				assert.equal((await focusedButton(page))?.text, "Confirm cancel");
				await page.keyboard.press("Space");
				await waitFor(
					() => finishTicket(world(), id).status === "cancelled",
					"cancelled",
				);
				await sleep(300);
				assert.equal(post.seen.length, 1, post.seen.join(", "));
			} finally {
				await post.stop();
			}
		},
	);
});
