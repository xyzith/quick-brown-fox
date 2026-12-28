/**
 * FOX-240 end to end, reading a long chat: only its newest batch loads, older
 * ones as the owner scrolls up, in headless Chromium. World:
 * fixtures/finish-world.ts; the chats are ended sessions whose logs are
 * written to the sessions dir, several batches long. Chats still at work:
 * e2e-chat-window-live.test.ts.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Locator } from "playwright";
import { controlSocket } from "../src/paths.ts";
import { gateAccount, gateRunner } from "./fixtures/agent-gates.ts";
import { agentPage } from "./fixtures/agents.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import { chatLine, endedChat } from "./fixtures/chat-time.ts";
import {
	ChatWindow,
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
import { waitFor } from "./fixtures/util.ts";

const PHONE = { width: 390, height: 844 };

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
	test("a long chat opens at its bottom with only the newest part: older messages are neither on the page nor downloaded [FOX-240 AC1]", async () => {
		const { chat, ended } = await start();
		const { lines, labels } = noteTurns(300);
		await chat.open(await ended("Long chat", [startLine, ...lines]));
		const last = labels.at(-1) as string;
		assert.ok(
			await chat.item(last).isVisible(),
			"the newest message is on the page",
		);
		assert.ok((await chat.scroll()).below < 2, "the chat is at its bottom");
		const shown = await chat.labels();
		assert.deepEqual(
			shown,
			labels.slice(-shown.length),
			"the page holds the newest messages, none missing",
		);
		const size = logSize(lines);
		assert.ok(
			chat.received() < size / 2,
			`the page downloaded ${chat.received()} of a ${size} byte chat`,
		);
		for (const old of [labels[0], labels[1], labels[labels.length / 4 + 1]]) {
			assert.ok(!shown.includes(old), `${old} is not on the page`);
			assert.ok(!chat.downloaded(old), `${old} was not downloaded`);
		}
	});

	for (const [where, viewport] of [
		["on a desktop", undefined],
		["on a phone", PHONE],
	] as const)
		test(`scrolling up near the oldest loaded message puts older ones above it by themselves, and what I read stays in place, ${where} [FOX-240 AC2]`, async () => {
			const { page, chat, ended } = await start();
			if (viewport) await page.setViewportSize(viewport);
			const { lines, labels } = noteTurns(300);
			await chat.open(await ended("Long chat", [startLine, ...lines]));
			// Once stopped at the very top, once a little below it.
			for (const below of [0, 30]) {
				const first = (await chat.labels())[0];
				assert.notEqual(first, labels[0], "older messages are not loaded yet");
				// Held back, so where I am when they arrive is known.
				await chat.hold(true);
				await chat.wheelUpUntil(
					async () => (await chat.scroll()).top === 0,
					"the wheel reaches the top of what is loaded",
				);
				if (below) await chat.wheel(below);
				const reading = await chat.inView();
				await chat.hold(false);
				await waitFor(
					async () => (await chat.labels())[0] !== first,
					`messages older than ${first} appear without a click`,
					10_000,
				);
				await chat.unmoved(reading, "as older ones appear");
				await chat.settled();
				await chat.unmoved(reading, "once they are all there");
				const shown = await chat.labels();
				assert.deepEqual(
					shown,
					labels.slice(-shown.length),
					"the older messages are above, in order",
				);
			}
		});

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

	test("tool calls loaded after their results show them at once: output, failure and Edit / Write diffs, as in a chat loaded from its start [FOX-240 AC4]", async () => {
		const { chat, ended } = await start();
		const file = "/srv/example/src/a.ts";
		const call = (id: string, name: string, input: object) => ({
			type: "assistant",
			message: {
				role: "assistant",
				content: [{ type: "tool_use", id, name, input }],
			},
		});
		const answer = (
			id: string,
			content: string,
			o: { is_error?: boolean; tool_use_result?: object } = {},
		) => ({
			type: "user",
			message: {
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: id,
						content,
						...(o.is_error && { is_error: true }),
					},
				],
			},
			...(o.tool_use_result && { tool_use_result: o.tool_use_result }),
		});
		const ask = {
			questions: [
				{
					question: "Which color?",
					header: "Color",
					multiSelect: false,
					options: [{ label: "Red" }, { label: "Blue" }],
				},
			],
		};
		const edit = {
			file_path: file,
			old_string: "const a = 1;",
			new_string: "const a = 2;",
		};
		const calls = [
			chatLine.user("please change these"),
			call("toolu_ok", "Bash", { command: "echo fine" }),
			call("toolu_bad", "Bash", { command: "run-broken" }),
			call("toolu_edit", "Edit", edit),
			call("toolu_write", "Write", {
				file_path: "/srv/example/new.ts",
				content: "one\ntwo\n",
			}),
			call("toolu_noedit", "Edit", { ...edit, old_string: "not there" }),
			call("toolu_ask", "AskUserQuestion", ask),
			{
				type: "control_request",
				request_id: "req-window-1",
				request: {
					subtype: "can_use_tool",
					tool_name: "AskUserQuestion",
					input: ask,
					tool_use_id: "toolu_ask",
				},
			},
		];
		const results = [
			answer("toolu_ok", "fine output"),
			answer("toolu_bad", "broken output", { is_error: true }),
			answer("toolu_edit", "The file has been updated.", {
				tool_use_result: {
					filePath: file,
					structuredPatch: [
						{
							oldStart: 41,
							oldLines: 3,
							newStart: 41,
							newLines: 3,
							lines: [
								" // before",
								"-const a = 1;",
								"+const a = 2;",
								" // after",
							],
						},
					],
				},
			}),
			answer("toolu_write", "File created successfully.", {
				tool_use_result: {
					type: "create",
					filePath: "/srv/example/new.ts",
					content: "one\ntwo\n",
					structuredPatch: [],
				},
			}),
			answer("toolu_noedit", "String to replace not found.", {
				is_error: true,
			}),
			answer("toolu_ask", "Blue"),
		];
		const end = [chatLine.reply("all changed"), chatLine.result()];
		const small = await ended("Short chat", [
			startLine,
			...calls,
			...results,
			...end,
		]);
		const large = await ended("Long chat", [
			startLine,
			...noteTurns(60).lines,
			...calls,
			// While they run, more than a batch of other output.
			...noteReplies(500, 1001).lines,
			...results,
			...end,
		]);

		const TOOLS = ["ok", "bad", "edit", "write", "noedit"].map(
			(t) => `toolu_${t}`,
		);
		const tool = (id: string) =>
			chat.items.locator(`details.tool[data-tool="${id}"]`);
		const looks = (l: Locator) =>
			l.evaluate((e) => ({
				classes: [...e.classList].sort(),
				open: e.hasAttribute("open"),
				text: e.textContent,
				rows: [...e.querySelectorAll(".diff-line")].map(
					(r) => `${r.className}|${r.textContent}`,
				),
			}));
		const card = () => chat.items.locator("fox-ask-card");
		const all = async () => ({
			tools: await Promise.all(TOOLS.map((id) => looks(tool(id)))),
			cards: await card().allTextContents(),
		});

		await chat.open(small);
		const want = await all();
		// What a chat loaded from its start shows is right to begin with.
		const [ok, bad, edited, written, refused] = want.tools;
		assert.match(ok.text ?? "", /fine output/);
		assert.ok(!ok.classes.includes("err"));
		assert.match(bad.text ?? "", /broken output/);
		assert.ok(bad.classes.includes("err"), "the failed call is marked");
		assert.equal(edited.rows.length, 4, "the Edit's patch with its context");
		assert.match(edited.rows.join("\n"), /42/, "numbered as in the file");
		assert.equal(written.rows.length, 2);
		assert.match(refused.text ?? "", /Not applied/);
		assert.deepEqual(want.cards.length, 1);
		assert.match(want.cards[0], /Answered.*Blue/s);

		await chat.open(large);
		assert.ok(
			await chat.items.getByText("all changed").isVisible(),
			"the newest message is on the page",
		);
		assert.equal(
			await tool("toolu_edit").count(),
			0,
			"the calls are older than what is loaded on opening",
		);
		await chat.wheelUpUntil(
			async () => (await tool("toolu_ok").count()) > 0,
			"the wheel reaches the calls",
		);
		await chat.settled();
		assert.deepEqual(await all(), want);
	});

	test("a short chat shows everything without scrolling, and nothing but it [FOX-240 AC8]", async () => {
		const { chat, ended } = await start();
		const { lines, labels } = noteTurns(2);
		await chat.open(await ended("Short chat", [startLine, ...lines]));
		assert.deepEqual(await chat.labels(), labels);
		assert.equal(await chat.notices("Session started"), 1);
		assert.ok((await chat.scroll()).below < 2, "it is at its bottom");
	});

	test("when the newest part shows almost nothing, older messages load without scrolling until the screen is full, not the whole chat [FOX-240 AC8]", async () => {
		const { chat, ended } = await start();
		const { lines, labels } = noteTurns(300);
		await chat.open(
			await ended("Long chat", [startLine, ...lines, ...progressLines(3000)]),
		);
		const box = await chat.scroll();
		assert.ok(box.full > box.height, "the messages fill the screen");
		assert.ok(box.below < 2, "the chat is at its bottom");
		const shown = await chat.labels();
		assert.deepEqual(shown, labels.slice(-shown.length));
		assert.ok(!shown.includes(labels[0]), "the start is not loaded");
		assert.ok(!chat.downloaded(labels[0]), "the start was not downloaded");
	});

	test("a chat of a few messages and then much that shows nothing loads back to its start by itself [FOX-240 AC8]", async () => {
		const { chat, ended } = await start();
		await chat.open(
			await ended("Quiet chat", [
				startLine,
				chatLine.user("note 0001 wait for it"),
				chatLine.reply("note 0002 waiting"),
				...progressLines(6000),
				chatLine.reply("note 0003 done"),
				chatLine.result(),
			]),
		);
		assert.deepEqual(await chat.labels(), [
			"note 0001",
			"note 0002",
			"note 0003",
		]);
		assert.equal(await chat.notices("Session started"), 1);
	});
});
