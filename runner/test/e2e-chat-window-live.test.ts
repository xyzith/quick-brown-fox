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
import { chatLine, endedChat } from "./fixtures/chat-time.ts";
import {
	ChatWindow,
	claudeWrites,
	logSize,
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
import {
	grokIdle,
	grokNewChat,
	grokReply,
	grokStart,
} from "./fixtures/grok.ts";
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

	test("Interrupt works from the newest part alone, and a chat between turns stays Idle as the start of its last turn loads [FOX-240 AC5]", async () => {
		const { chat, live, send, writes, idle } = await start();
		const id = await live(
			noteTurns(20).lines,
			"SLEEP 600000",
			'"text":"SLEEP 600000"',
		);
		await writes(id, noteReplies(600, 1001).lines);
		await chat.open(id);
		assert.ok(
			!(await chat.labels()).includes("note 1001"),
			"the turn's start is not loaded",
		);
		await interrupt(chat).click({ timeout: 5000 });
		await chat.items
			.locator(".result.interrupted")
			.waitFor({ timeout: 10_000 });
		await send(id, "and now this");
		await chat.items
			.getByText("echo: and now this")
			.waitFor({ timeout: 10_000 });
		await idle(id);
		await chat.leave();

		await chat.open(id);
		const quiet = async (when: string) => {
			await idleShown(chat, `the status line says Idle ${when}`);
			assert.ok(!(await interrupt(chat).isVisible()), `no Interrupt ${when}`);
		};
		await quiet("on opening");
		const begin = chat.items
			.locator(".msg.user")
			.filter({ hasText: "SLEEP 600000" });
		assert.equal(await begin.count(), 0, "the turn's start is not loaded");
		await chat.wheelUpUntil(
			async () => (await begin.count()) > 0,
			"the wheel reaches the turn's start",
		);
		await chat.settled();
		await quiet("with the turn's start loaded");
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

	test("a question I scrolled up to stays in place while the messages around it load, and can be answered [FOX-240 AC6] [FOX-240 AC2]", async () => {
		const { chat, live, writes } = await start();
		const id = await live(noteTurns(60).lines, "ASK", '"can_use_tool"');
		await writes(id, noteReplies(1000, 1001).lines);
		await chat.open(id);
		const card = chat.pane.locator("fox-ask-card");
		const top = () => card.evaluate((e) => e.getBoundingClientRect().top);
		await chat.hold(true);
		await chat.wheelUpUntil(
			async () => (await chat.scroll()).top === 0,
			"the wheel reaches the question, above all that is loaded",
		);
		assert.ok(!(await chat.labels()).includes("note 1001"));
		await card.locator('input[value="Blue"]').check();
		const was = await top();
		await chat.hold(false);
		await waitFor(
			async () => (await chat.labels()).includes("note 0360"),
			"what came before the question loads",
			20_000,
		);
		await chat.settled();
		const now = await top();
		assert.ok(Math.abs(now - was) <= 2, `its top went from ${was} to ${now}`);
		await card.getByRole("button", { name: "Send" }).click();
		await idleShown(chat, "the answer reached claude");
	});

	test("a new message while I read older ones, or while older ones load, moves nothing, and shows at the bottom [FOX-240 AC7] [FOX-240 AC2]", async () => {
		const { chat, live, send, idle } = await start();
		const id = await live(noteTurns(200).lines, "hello", "echo: hello");
		await idle(id);
		await chat.open(id);
		const reply = (text: string) =>
			chat.items.locator(".msg.assistant").filter({ hasText: `echo: ${text}` });

		await chat.wheel(-2000);
		await chat.settled();
		const reading = await chat.inView();
		assert.equal(await reply("first news").count(), 0);
		await send(id, "first news");
		await reply("first news").waitFor({ state: "attached", timeout: 10_000 });
		await chat.unmoved(reading, "as a message arrives");
		await chat.wheelToBottom();
		assert.ok(await reply("first news").isVisible());

		// An older part and a new message arrive together.
		await chat.wheelToBottom();
		const first = (await chat.labels())[0];
		assert.notEqual(first, "note 0001", "older messages are not loaded yet");
		await chat.hold(true);
		await chat.wheelUpUntil(
			async () => (await chat.scroll()).top === 0,
			"the wheel reaches the top of what is loaded",
		);
		const top = await chat.inView();
		await send(id, "second news");
		await idle(id);
		await chat.hold(false);
		await waitFor(
			async () =>
				(await chat.labels())[0] !== first &&
				(await reply("second news").count()) === 1,
			"the older messages and the new one appear",
			10_000,
		);
		await chat.settled();
		await chat.unmoved(top, "as older and new ones arrive");
		await chat.wheelToBottom();
		assert.ok(await reply("second news").isVisible());
		assert.equal(await reply("second news").count(), 1);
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

	test("a long Grok chat opens at its newest part and loads the rest as I scroll up [FOX-240 AC1] [FOX-240 AC3]", async () => {
		const { w, d, agent, admin: a } = await grokStart();
		admin = a;
		const chat = new ChatWindow(a.page);
		const id = await grokNewChat(a.page, agent, "hi there");
		await grokReply(a.page, "echo: hi there");
		await grokIdle(d, "nova", id);
		await chat.leave();
		const { lines, labels } = noteTurns(200);
		await claudeWrites(w, d, id, [...lines, chatLine.reply("the newest")]);
		await chat.open(id);
		assert.ok(await chat.items.getByText("the newest").isVisible());
		assert.ok((await chat.scroll()).below < 2, "the chat is at its bottom");
		const size = logSize(lines);
		assert.ok(
			chat.received() < size / 2,
			`the page downloaded ${chat.received()} of a ${size} byte chat`,
		);
		assert.ok(!chat.downloaded(labels[0]), "the start was not downloaded");
		await chat.wheelUpUntil(
			async () =>
				(await chat.items.getByText("echo: hi there").count()) > 0 &&
				(await chat.scroll()).top === 0,
			"the wheel reaches the chat's start",
		);
		await chat.settled();
		assert.deepEqual(await chat.labels(), labels);
		assert.equal(await chat.items.getByText("echo: hi there").count(), 1);
	});
});
