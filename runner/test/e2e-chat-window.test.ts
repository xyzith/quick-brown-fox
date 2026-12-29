/**
 * FOX-240 end to end, reading a long chat: only its newest batch loads, older
 * ones as the owner scrolls up, in headless Chromium. World:
 * fixtures/finish-world.ts; the chats are ended sessions whose logs are
 * written to the sessions dir, several batches long. Chats still at work:
 * e2e-chat-window-live.test.ts.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { controlSocket } from "../src/paths.ts";
import { gateAccount, gateRunner } from "./fixtures/agent-gates.ts";
import { agentPage } from "./fixtures/agents.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import { chatLine, endedChat } from "./fixtures/chat-time.ts";
import { ChatWindow, noteTurns, startLine } from "./fixtures/chat-window.ts";
import {
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-chat-window-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

async function start() {
	const w = await finishWorld({ order: ["nova", "rho"] });
	await gateRunner(w, "nova", [gateAccount("1")]);
	admin = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
	return {
		page: admin.page,
		chat: new ChatWindow(admin.page),
		ended: (title: string, lines: object[]) =>
			endedChat(w.paths.nova.stateDir, w.clones.nova, title, lines),
	};
}

describe("a long chat loads as it is read (FOX-240)", () => {
	test("scrolled to its start, the chat shows every message once in the original order, and loads nothing more [FOX-240 AC3]", async () => {
		const { chat, ended } = await start();
		const older = noteTurns(100);
		const newer = noteTurns(100, 601);
		const labels = [...older.labels, ...newer.labels];
		const id = await ended("Long chat", [
			startLine,
			...older.lines,
			// One line too big to send: a notice stands in for it.
			chatLine.reply("x".repeat(250_000)),
			...newer.lines,
		]);
		await chat.open(id);
		assert.notEqual(
			(await chat.labels())[0],
			labels[0],
			"the start is not loaded on opening",
		);
		await chat.wheelUpUntil(
			async () =>
				(await chat.labels())[0] === labels[0] &&
				(await chat.scroll()).top === 0,
			"the wheel reaches the chat's start",
		);
		await chat.settled();
		const whole = async () => ({
			labels: await chat.labels(),
			turns: await chat.items.locator(".result.ok").count(),
			started: await chat.notices("Session started"),
			tooBig: await chat.notices("message was too big"),
		});
		const want = { labels, turns: 200, started: 1, tooBig: 1 };
		assert.deepEqual(await whole(), want);
		const got = chat.received();
		for (let i = 0; i < 5; i++) await chat.wheel(-1500);
		await chat.wheel(800);
		await chat.wheel(-1500);
		await chat.settled();
		assert.ok(
			chat.received() - got < 20_000,
			`no more is downloaded at the start: ${chat.received() - got} characters`,
		);
		assert.deepEqual(await whole(), want);
	});
});
