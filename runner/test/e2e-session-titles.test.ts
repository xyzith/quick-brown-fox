/**
 * FOX-234 end to end: what the conversation list calls each session. The
 * ones the system opens (a ticket, a followup's planner, a concept's
 * discussion and planning) have a short title of their own, a typed one its
 * first message; a ticket's row leaves its branch out; a title takes up to
 * two lines. Each test its own hub, runner (fake claude) and paired page in
 * headless Chromium (`goalWorld`); every session is started from the page or
 * by the scheduler, and read from its row.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Locator, Page } from "playwright";
import { closeBrowser } from "./fixtures/browser.ts";
import { cliOk, GOAL_REPO, goalWorld } from "./fixtures/concept-goals.ts";
import {
	chatOpened,
	conceptAdd,
	conceptSession,
	discussConcept,
	planConcept,
} from "./fixtures/concepts.ts";
import {
	type RepoWorld,
	repoApprove,
	repoDevice,
	repoReady,
	repoSetup,
	repoStatus,
	repoTeardown,
	repoTicket,
} from "./fixtures/repo-world.ts";
import {
	button,
	openTicket,
	plannerLinked,
	ticketDetail,
	ticketRow,
} from "./fixtures/tickets-ui.ts";
import { emitText } from "./fixtures/turns.ts";
import { runnerCli, waitFor } from "./fixtures/util.ts";

const SHORT = { timeout: 10_000 };
const TITLE = "Repos 分頁：新增 repo 時檢查 Git URL 是否連得上";

before(() => repoSetup("fox-e2e-session-titles-", { web: true }));
afterEach(repoTeardown);
after(closeBrowser);

const chat = (page: Page) => page.locator("fox-app main > fox-chat");

/** Session `sid`'s row in the conversation list, shown. */
async function rowOf(page: Page, sid: string) {
	await page.goto("/admin#/chat");
	const row = chat(page).locator(
		`nav.sessions button.session[data-session="${sid}"]`,
	);
	await row.waitFor(SHORT);
	return row;
}
const titleIn = (row: Locator) => row.locator("span.title");
const titleOf = async (page: Page, sid: string) =>
	(await titleIn(await rowOf(page, sid)).textContent()) ?? "";
/** The title after its role mark (`[planner] `), if it has one. */
const unmarked = (title: string) => title.replace(/^\[\w+\] /, "");

/** An approved ticket the scheduler started; its id and session. */
async function runningTicket(w: RepoWorld, title: string) {
	const id = await repoReady(w, title, GOAL_REPO.name);
	await repoStatus(w, id, "running");
	return { id, sid: repoTicket(w, id).sessions.at(-1) as string };
}

/** 「+ New chat」, `prompt` typed, Start; the session the page opens. */
async function typedChat(page: Page, prompt: string, mode = "plain") {
	await page.goto("/admin#/chat");
	await button(chat(page), "+ New chat").click(SHORT);
	const form = chat(page).locator("section.pane.new");
	await form.getByLabel("Mode").selectOption(mode, SHORT);
	await form.getByLabel("Prompt").fill(prompt, SHORT);
	await form.locator('button[type="submit"]').click(SHORT);
	// The form itself is #/chat/new.
	await page.waitForURL(/#\/chat\/[0-9a-f-]{36}$/, SHORT);
	return chatOpened(page);
}

describe("titles in the conversation list (FOX-234)", () => {
	test("a started ticket's row and chat head say FOX-N: its title; claude's first message still opens with Work on Quick Brown Fox ticket [FOX-234 AC1]", async () => {
		const { w, page } = await goalWorld();
		const { id, sid } = await runningTicket(w, TITLE);
		const { first } = await conceptSession(w, sid);
		assert.equal(
			first.split("\n")[0],
			`Work on Quick Brown Fox ticket FOX-${id}: ${TITLE}`,
		);
		assert.equal(await titleOf(page, sid), `FOX-${id}: ${TITLE}`);
		await (await rowOf(page, sid)).click(SHORT);
		await chat(page)
			.locator(".chat-head strong")
			.getByText(`FOX-${id}: ${TITLE}`, { exact: true })
			.waitFor(SHORT);
	});

	test("the new session of a ticket whose last one was stopped by the safeguards has the same title [FOX-234 AC1]", async () => {
		const { w, page } = await goalWorld();
		const { id, sid } = await runningTicket(w, TITLE);
		const sent = await (await repoDevice(w)).command(
			"session.send",
			{
				sessionId: sid,
				text: emitText([
					{ type: "system", subtype: "model_refusal_no_fallback" },
				]),
			},
			undefined,
			"nova",
		);
		assert.equal(sent.ok, true, sent.error ?? "");
		await repoStatus(w, id, "blocked");
		await repoApprove(w, id);
		const next = await waitFor(() => {
			const last = repoTicket(w, id).sessions.at(-1);
			return last !== sid && last;
		}, "a new session");
		assert.equal(await titleOf(page, next), `FOX-${id}: ${TITLE}`);
	});

	test("the planner opened from followup F1 of a ticket: its row says FOX-N F1: the followup's title [FOX-234 AC2]", async () => {
		const { w, page } = await goalWorld();
		const { id, sid } = await runningTicket(w, TITLE);
		const { env } = await conceptSession(w, sid);
		const followup = "Repos 分頁的錯誤訊息被截斷";
		cliOk(
			await runnerCli(env, [
				...["ticket", "followup", "--title", followup],
				...["--note", "Seen on a narrow window"],
			]),
		);
		await openTicket(page, id);
		const item = ticketDetail(page).locator('.followup[data-followup="F1"]');
		await button(item, "Make draft").click(SHORT);
		const planner = await plannerLinked(item);
		assert.equal(
			await titleOf(page, planner),
			`[planner] FOX-${id} F1: ${followup}`,
		);
	});

	test("a concept's discussion and its planner: their rows say Discuss: and Plan: its name [FOX-234 AC3]", async () => {
		const { w, http, page } = await goalWorld();
		const c = await conceptAdd(http, "Smart watering", "a sensor per bed");
		const talk = await discussConcept(w, page, c, "is one sensor enough?");
		const plan = await planConcept(w, page, c, GOAL_REPO.name);
		assert.deepEqual(
			[
				unmarked(await titleOf(page, talk.sid)),
				unmarked(await titleOf(page, plan.sid)),
			],
			["Discuss: Smart watering", "Plan: Smart watering"],
		);
	});

	test("a chat the owner typed: its row says how the message begins [FOX-234 AC4]", async () => {
		const { page } = await goalWorld();
		const line = "Why does the login page flash once after a reload?";
		const sid = await typedChat(page, `${line}\n${"More detail. ".repeat(20)}`);
		const title = await titleOf(page, sid);
		assert.ok(title.startsWith(line), title);
	});

	test("a ticket's row leaves out its branch, the row of the owner's own worktree chat has it [FOX-234 AC5]", async () => {
		const { w, page } = await goalWorld();
		const ticket = await runningTicket(w, TITLE);
		const own = await typedChat(page, "Try another layout", "worktree");
		const branch = (sid: string) => `fox/${sid.slice(0, 8)}`;
		const ownText = (await (await rowOf(page, own)).textContent()) ?? "";
		assert.ok(ownText.includes(branch(own)), ownText);
		const text = (await (await rowOf(page, ticket.sid)).textContent()) ?? "";
		assert.ok(!text.includes(branch(ticket.sid)), text);
	});

	test("a title too long for two lines wraps and is cut at the second, a short one takes one line; the ticket list keeps one line [FOX-234 AC6]", async () => {
		const { w, page } = await goalWorld();
		await page.setViewportSize({ width: 1440, height: 900 });
		const long =
			"對話清單的標題太長時應該換行顯示而不是只剩下開頭幾個字".repeat(3);
		const longSid = await typedChat(page, long);
		const shortSid = await typedChat(page, "Short one");
		/** How many of its own lines the title's box is high, and what it hides. */
		const box = (title: Locator) =>
			title.evaluate((e) => {
				const s = getComputedStyle(e);
				const pad =
					Number.parseFloat(s.paddingTop) + Number.parseFloat(s.paddingBottom);
				return {
					lines:
						Math.round(
							((e.clientHeight - pad) / Number.parseFloat(s.lineHeight)) * 10,
						) / 10,
					cutBelow: e.scrollHeight > e.clientHeight + 1,
					cutAside: e.scrollWidth > e.clientWidth + 1,
				};
			});
		const one = { lines: 1, cutBelow: false, cutAside: false };
		assert.deepEqual(await box(titleIn(await rowOf(page, shortSid))), one);
		assert.deepEqual(await box(titleIn(await rowOf(page, longSid))), {
			lines: 2,
			cutBelow: true,
			cutAside: false,
		});
		const { id } = await runningTicket(w, long);
		await openTicket(page, id);
		assert.deepEqual(await box(titleIn(ticketRow(page, id))), {
			...one,
			cutAside: true,
		});
	});
});
