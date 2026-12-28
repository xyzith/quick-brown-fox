/**
 * FOX-102 in the page (headless Chromium): the 工單 detail's cancel says
 * what the cleanup does before it is confirmed, a cancel from the page
 * makes the runner clean up, and the cleaned-up sessions leave the 對話
 * list for 已封存. Each test its own hub with a NOVA runner
 * (`fixtures/finish-world.ts`); the page pairs with NOVA.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page } from "playwright";
import { controlSocket } from "../src/paths.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import { closeBrowser, openAdmin, pairInPage } from "./fixtures/browser.ts";
import {
	busyOn,
	cancelByOwner,
	claudePid,
	cleanupLogged,
	leadWorker,
	processAlive,
	sessionGone,
} from "./fixtures/cancel-cleanup.ts";
import {
	finishDevice as deviceOf,
	finishSetup,
	finishTeardown,
	finishWorld as freshWorld,
	finishTicket as must,
	finishReady as readyTicket,
	finishRunner as upRunner,
	type FinishWorld as World,
} from "./fixtures/finish-world.ts";
import { msPick } from "./fixtures/multi-select.ts";
import { runningOn, sessionIdle, worktreeOf } from "./fixtures/reassign.ts";
import { button, openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

/** A page on the world's hub, paired with NOVA. */
async function pagePairedWithNova(w: World): Promise<Page> {
	const a = await openAdmin(w.http, ownerHeaders);
	await pairInPage(a.page, controlSocket(w.paths.nova), "Playwright");
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	return a.page;
}

/** A running ticket on NOVA whose lead session finished its first turn. */
async function runningTicket(w: World, title: string) {
	const id = await readyTicket(w, title);
	const sid = await runningOn(w, id, "nova");
	await sessionIdle(w, "nova", sid);
	return { id, sid, wt: worktreeOf(w, "nova", sid) };
}

const cancelTrigger = (page: Page) =>
	button(ticketDetail(page), "Cancel ticket");
const confirmCancel = (page: Page) =>
	button(ticketDetail(page), "Confirm cancel");
/** The detail's visible text (rendered, so hidden parts are left out). */
const detailText = (page: Page) =>
	ticketDetail(page).evaluate(
		// biome-ignore lint/performance/useDomNodeTextContent: AC8 is about the text the owner sees
		(e) => (e as HTMLElement).innerText,
	);

/** What the cancel's confirmation must say (FOX-102 AC8), loosely. */
const WARNINGS = [
	/session/i,
	/worktree/i,
	/branch/i,
	/fox-sync/i,
	/cannot be undone/i,
];

const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const sessionList = (page: Page) => chat(page).locator("nav.sessions");
const sessionRow = (page: Page, id: string) =>
	sessionList(page).locator(`button.session[data-session="${id}"]`);

/** The 對話 tab with its list loaded afresh. */
async function chatList(page: Page) {
	const tab = page
		.locator("nav.tabs")
		.getByRole("button", { name: "Chat", exact: true });
	await tab.click();
	await chat(page).waitFor();
	await tab.click();
}

before(() => finishSetup("fox-e2e-cancel-cleanup-ui-", { web: true }));
afterEach(finishTeardown);
after(closeBrowser);

describe("cancelling a ticket from the page (FOX-102)", () => {
	test("the owner cancels a running ticket in the 工單 detail (Cancel ticket, Confirm cancel) while its claude is mid-turn: NOVA stops claude, removes the worktree and fox/<id8>, and the log says Cleanup done [FOX-102 AC1]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const page = await pagePairedWithNova(w);
		const { id, sid, wt } = await runningTicket(w, "從頁面取消");
		await writeFile(join(wt, "wip.txt"), "uncommitted\n");
		const sent = await d.command(
			"session.send",
			{ sessionId: sid, text: "SLEEP 60000" },
			undefined,
			"nova",
		);
		assert.equal(sent.ok, true, sent.error ?? "");
		await busyOn(d, "nova", sid);
		const pid = await claudePid(w, "nova", sid);
		await openTicket(page, id);
		await cancelTrigger(page).click({ timeout: 10_000 });
		await confirmCancel(page).click({ timeout: 10_000 });
		await waitFor(
			() => must(w, id).status === "cancelled",
			"the ticket is cancelled",
			10_000,
		);
		assert.match(await cleanupLogged(w, id), /^Cleanup done/);
		await waitFor(() => !processAlive(pid), "claude stopped", 5_000);
		assert.ok(!existsSync(wt), "the worktree is gone");
		assert.ok(sessionGone(w, "nova", sid), "the local branch is gone");
	});

	test("pressing Cancel ticket on a ticket with a session shows, while it asks to confirm, that it stops the sessions, deletes worktrees and branches (the one handed in to fox-sync too) and cannot be undone; nothing of it before [FOX-102 AC8]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const page = await pagePairedWithNova(w);
		const { id } = await runningTicket(w, "取消前的警告");
		await openTicket(page, id);
		await cancelTrigger(page).waitFor({ timeout: 10_000 });
		const before = await detailText(page);
		assert.doesNotMatch(before, /cannot be undone/i, "not before the press");
		assert.doesNotMatch(before, /fox-sync/i, "not before the press");
		await cancelTrigger(page).click();
		await confirmCancel(page).waitFor({ timeout: 10_000 });
		const text = await waitFor(
			async () => {
				const t = await detailText(page);
				return WARNINGS.every((re) => re.test(t)) && t;
			},
			"the confirmation says what the cleanup does",
			5_000,
		).catch(async (e: Error) => {
			throw new Error(
				`${e.message}; the detail says: ${await detailText(page)}`,
			);
		});
		for (const re of WARNINGS) assert.match(text, re);
		// Keep: nothing is cancelled.
		await button(ticketDetail(page), "Keep").click();
		assert.equal(must(w, id).status, "running");
	});

	test("after the cleanup the ticket's lead and worker sessions are gone from the 對話 list, show under 狀態＝已封存, and their transcript is still there [FOX-102 AC9]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const page = await pagePairedWithNova(w);
		const { id, sid } = await runningTicket(w, "封存在列表裡");
		const worker = await leadWorker(w, d, "nova", id, sid);
		await chatList(page);
		await sessionRow(page, sid).waitFor({ timeout: 10_000 });
		await cancelByOwner(w, id);
		await cleanupLogged(w, id);
		await chatList(page);
		for (const s of [sid, worker.sid])
			await sessionRow(page, s).waitFor({ state: "detached", timeout: 5_000 });
		await msPick(sessionList(page).locator("fox-multi-select"), "Archived");
		const archived = sessionList(page).locator(
			'section.session-section[data-section="archived"]',
		);
		await archived
			.locator(`button.session[data-session="${sid}"]`)
			.waitFor({ timeout: 5_000 });
		// The group folds its ended worker: unfold it (the State popup closed first).
		await page.keyboard.press("Escape");
		await archived.locator("button.more-workers").click();
		await archived
			.locator(`button.session[data-session="${worker.sid}"]`)
			.waitFor({ timeout: 5_000 });
		// The transcript opens from 已封存.
		await archived.locator(`button.session[data-session="${sid}"]`).click();
		await chat(page)
			.locator("section.pane.chat")
			.getByText("echo:", { exact: false })
			.first()
			.waitFor({ timeout: 10_000 });
	});
});
