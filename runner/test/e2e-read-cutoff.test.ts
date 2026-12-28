/**
 * FOX-259: the chat page's reads that lose their answer, because the runner
 * is killed or the page's connection to the hub breaks, are read again as
 * soon as the connection is back. Each test its own hub, runner process and
 * paired page in headless Chromium (`fixtures/read-cutoff.ts`).
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import { noteReplies, noteTurns } from "./fixtures/chat-window.ts";
import {
	cutoffChat,
	killMidRead,
	newRunner,
	noReadError,
	reloadChat,
	showsSoon,
} from "./fixtures/read-cutoff.ts";
import { repoSetup, repoTeardown } from "./fixtures/repo-world.ts";
import { waitFor } from "./fixtures/util.ts";

before(() => repoSetup("fox-e2e-read-cutoff-", { web: true }));
afterEach(repoTeardown);
after(() => closeBrowser());

/** An open short chat, and the messages that come in while its read is cut off. */
async function shortChat() {
	const old = noteTurns(3);
	const fresh = noteReplies(3, 1001);
	const c = await cutoffChat(old);
	assert.deepEqual(await c.chat.labels(), old.labels, "the chat is open");
	const all = [...old.labels, ...fresh.labels];
	return { c, fresh, all };
}

/** The messages that came in show soon, each once, with no error about the cut-off `read`. */
async function newShownOnce(
	{ c, fresh, all }: Awaited<ReturnType<typeof shortChat>>,
	read: Parameters<typeof noReadError>[1],
) {
	await showsSoon(
		c,
		read,
		(l) => l.includes(fresh.labels[2]),
		"the new messages show",
	);
	assert.deepEqual(await c.chat.labels(), all, "each message once");
	await noReadError(c, read);
}

/** The read of what is new in an open chat, not of its older part. */
const newest = (body: { before?: unknown }) => body.before === undefined;

describe("a read cut off by a lost connection (FOX-259)", () => {
	for (const [what, type] of [
		["the newest messages", "session.history"],
		["the session list", "session.list"],
	] as const)
		test(`the runner is killed before it answers the read of ${what}: with a new runner the new messages show within 5 s, with no error [FOX-259 AC1]`, async () => {
			const chat = await shortChat();
			const { c, fresh } = chat;
			const read = c.link.holdNext(type, newest);
			await reloadChat(c);
			await killMidRead(c, read, () => c.writes(fresh.lines));
			await newRunner(c);
			await newShownOnce(chat, read);
		});

	test("the browser's connection to the hub breaks before the newest messages are answered: once it is back they show within 5 s, with no error [FOX-259 AC2]", async () => {
		const chat = await shortChat();
		const { c, fresh } = chat;
		const read = c.link.holdNext("session.history", newest);
		await reloadChat(c);
		await waitFor(() => read.sent, "the page sends the read", 10_000);
		await c.writes(fresh.lines);
		read.pending("when the connection breaks");
		const { opened } = c.link;
		await c.link.cut();
		await waitFor(
			() => c.link.opened > opened && c.link.online,
			"the page is connected again",
			10_000,
		);
		await newShownOnce(chat, read);
	});

	test("the runner is killed while older messages load: with a new runner they show above by themselves within 5 s, none missing or twice [FOX-259 AC3]", async () => {
		const { lines, labels } = noteTurns(150);
		const c = await cutoffChat({ lines, labels });
		const loaded = await c.chat.labels();
		assert.notEqual(loaded[0], labels[0], "older messages are not loaded yet");
		const read = c.link.holdNext(
			"session.history",
			(b) => typeof b.before === "number",
		);
		await c.chat.wheelUpUntil(
			async () => read.sent,
			"scrolling up asks for older messages",
		);
		await killMidRead(c, read);
		assert.deepEqual(await c.chat.labels(), loaded, "nothing older came");
		await newRunner(c);
		await showsSoon(
			c,
			read,
			(l) => l[0] !== loaded[0],
			"the older messages show above",
		);
		await c.chat.settled();
		const shown = await c.chat.labels();
		assert.ok(shown.length > loaded.length, "the older messages are added");
		assert.deepEqual(shown, labels.slice(-shown.length), "all in order, once");
		await c.chat.wheelUpUntil(
			async () => (await c.chat.labels())[0] === labels[0],
			"the wheel reaches the first message",
		);
		assert.deepEqual(await c.chat.labels(), labels, "the whole chat, once");
	});
});
