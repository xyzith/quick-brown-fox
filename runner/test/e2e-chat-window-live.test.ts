/**
 * FOX-240 end to end, a long chat whose claude is still attached: its status,
 * its question and new messages while only the newest part is loaded, in
 * headless Chromium. World: fixtures/finish-world.ts with the fake claude (and
 * the fake Grok); a chat gets its length from an ended session's log, resumed
 * by a message, and from lines added to its log as claude would write them.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { controlSocket } from "../src/paths.ts";
import { gateAccount, gateRunner } from "./fixtures/agent-gates.ts";
import { agentPage } from "./fixtures/agents.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import { endedChat } from "./fixtures/chat-time.ts";
import {
	ChatWindow,
	claudeWrites,
	noteReplies,
	noteTurns,
	progressLines,
	startLine,
} from "./fixtures/chat-window.ts";
import {
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { grokIdle } from "./fixtures/grok.ts";
import { sessionOut } from "./fixtures/reassign.ts";
import { waitFor } from "./fixtures/util.ts";

let admin: AdminPage | undefined;
/** Ends the turn a failed test left running, which the runner's stop would wait for. */
let endTurn: (() => Promise<unknown>) | undefined;

before(() => finishSetup("fox-e2e-chat-window-live-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await endTurn?.().catch(() => {});
	endTurn = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

async function start() {
	const w = await finishWorld({ order: ["nova", "rho"] });
	const { d } = await gateRunner(w, "nova", [gateAccount("1")]);
	admin = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
	const chat = new ChatWindow(admin.page);
	await chat.leave();
	const send = (id: string, text: string) =>
		d.request("session.send", { sessionId: id, text }, "nova");
	const wrote = (id: string, text: string) =>
		waitFor(
			async () => (await sessionOut(w, "nova", id)).includes(text),
			`claude wrote ${text}`,
		);
	return {
		chat,
		send,
		/** claude's own lines, added to live session `id`'s log. */
		writes: (id: string, lines: object[]) => claudeWrites(w, d, id, lines),
		/** A chat with this log behind it, its claude resumed with `message` and having written `until`. */
		async live(lines: object[], message: string, until: string) {
			const id = await endedChat(
				w.paths.nova.stateDir,
				w.clones.nova,
				"Long chat",
				[startLine, ...lines],
			);
			await send(id, message);
			endTurn = () => d.request("session.interrupt", { sessionId: id }, "nova");
			await wrote(id, until);
			return id;
		},
		idle: (id: string) => grokIdle(d, "nova", id),
	};
}

/** The status line as shown (its hidden parts left out). */
const status = async (chat: ChatWindow) =>
	(await chat.pane.locator("div.busy").allInnerTexts()).join("");
const idleShown = (chat: ChatWindow, what: string) =>
	waitFor(async () => /Idle/.test(await status(chat)), what, 5000);
const interrupt = (chat: ChatWindow) => chat.pane.locator("button.interrupt");
const AT_WORK = /working|Running|Thinking|Replying/;

describe("a long chat still at work (FOX-240)", () => {
	test("a turn whose start is not loaded still shows as in progress, also after older turns load, and Interrupt stops it [FOX-240 AC5]", async () => {
		const { chat, live, writes } = await start();
		const id = await live(
			noteTurns(60).lines,
			"SLEEP 600000",
			'"text":"SLEEP 600000"',
		);
		const turn = noteReplies(600, 1001);
		await writes(id, turn.lines);
		await chat.open(id);
		const working = async (when: string) => {
			await waitFor(
				async () => AT_WORK.test(await status(chat)),
				`the status line says a turn runs ${when}`,
				5000,
			).catch(async (e: Error) =>
				assert.fail(`${e.message}: ${await status(chat)}`),
			);
			assert.ok(await interrupt(chat).isVisible(), `Interrupt shows ${when}`);
			assert.ok(await interrupt(chat).isEnabled(), `Interrupt is on ${when}`);
		};
		const begin = chat.items
			.locator(".msg.user")
			.filter({ hasText: "SLEEP 600000" });
		assert.equal(await begin.count(), 0, "the turn's start is not loaded");
		await working("on opening");
		// Turns that ended before it: their ends must not end this one.
		await chat.wheelUpUntil(
			async () => (await chat.items.locator(".result.ok").count()) > 0,
			"the wheel reaches the earlier turns",
		);
		assert.equal(await begin.count(), 1, "the turn's start shows once");
		await working("with older turns loaded");
		await interrupt(chat).click();
		await chat.items
			.locator(".result.interrupted")
			.waitFor({ timeout: 10_000 });
		await idleShown(chat, "the turn is over");
		assert.ok(!(await interrupt(chat).isVisible()), "nothing to interrupt");
	});

	test("a question followed by more than a batch of other output is on the page, once, and can be answered [FOX-240 AC6]", async () => {
		const { chat, live, writes } = await start();
		const id = await live(noteTurns(60).lines, "ASK", '"can_use_tool"');
		await writes(id, [
			...noteReplies(300, 1001).lines,
			...progressLines(2500),
			...noteReplies(100, 1301).lines,
		]);
		await chat.open(id);
		assert.ok(
			!(await chat.labels()).includes("note 1001"),
			"what came right after the question is not loaded",
		);
		const card = chat.pane.locator("fox-ask-card");
		await card
			.first()
			.waitFor({ timeout: 5000 })
			.catch(() => assert.fail("the question's card is on the page"));
		assert.equal(await card.count(), 1, "one card");
		assert.match(await status(chat), /waiting for your answer/);
		// The place in the chat where it was asked.
		await chat.wheelUpUntil(
			async () => (await chat.labels()).includes("note 0360"),
			"the wheel reaches what came before the question",
		);
		await chat.settled();
		assert.equal(await card.count(), 1, "still one card");
		// Afresh, answered from what opens.
		await chat.open(id);
		await card.locator('input[value="Blue"]').check({ timeout: 5000 });
		await card.getByRole("button", { name: "Send" }).click();
		await chat.items
			.locator(".msg.assistant")
			.filter({ hasText: "Blue" })
			.waitFor({ timeout: 10_000 });
		await waitFor(
			async () => /Answered/.test((await card.textContent()) ?? ""),
			"the card says Answered",
			5000,
		);
		await idleShown(chat, "the turn went on and ended");
	});

	test("messages that arrive while I scroll to the start are there once each, in order with all the others [FOX-240 AC3] [FOX-240 AC7]", async () => {
		const { chat, live, writes, idle } = await start();
		const old = noteTurns(150);
		const id = await live(old.lines, "hello", "echo: hello");
		await idle(id);
		await chat.open(id);
		assert.notEqual((await chat.labels())[0], "note 0001");
		const news = noteReplies(30, 2001);
		let sent = 0;
		await chat.wheelUpUntil(async () => {
			if (sent < news.lines.length) {
				await writes(id, news.lines.slice(sent, sent + 3));
				sent += 3;
			}
			return (
				(await chat.labels())[0] === "note 0001" &&
				(await chat.scroll()).top === 0
			);
		}, "the wheel reaches the chat's start");
		if (sent < news.lines.length) await writes(id, news.lines.slice(sent));
		await waitFor(
			async () => (await chat.labels()).at(-1) === news.labels.at(-1),
			"the newest message shows",
			10_000,
		);
		await chat.settled();
		assert.deepEqual(await chat.labels(), [...old.labels, ...news.labels]);
	});
});
