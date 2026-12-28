/**
 * FOX-219 end to end: the time on each chat item, and "no output for …" in
 * the status line, in headless Chromium. World: fixtures/finish-world.ts with
 * the fake claude, whose lines carry their time as the real one's do. Ended
 * sessions are written to the sessions dir. The silence test takes about two
 * minutes: the line only shows after a full minute without output.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Locator } from "playwright";
import { controlSocket } from "../src/paths.ts";
import { gateAccount, gateChat, gateRunner } from "./fixtures/agent-gates.ts";
import { agentPage } from "./fixtures/agents.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import {
	atLine,
	chatLine,
	endedChat,
	noonZone,
	openChat,
	showsTime,
	statusLine,
	timesIn,
} from "./fixtures/chat-time.ts";
import {
	finishHubReboot,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { grokSend } from "./fixtures/grok.ts";
import { sessionOut } from "./fixtures/reassign.ts";
import { emitText, jsonLines } from "./fixtures/turns.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-chat-time-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

async function start() {
	const w = await finishWorld({ order: ["nova", "rho"] });
	const { d } = await gateRunner(w, "nova", [gateAccount("1")]);
	const zone = noonZone();
	admin = await agentPage(w.http, controlSocket(w.paths.nova), "nova", zone);
	const ended = (title: string, lines: object[]) =>
		endedChat(w.paths.nova.stateDir, w.clones.nova, title, lines);
	/** The session's stdout lines so far. */
	const lines = async (id: string) =>
		jsonLines(await sessionOut(w, "nova", id)) as {
			type: string;
			timestamp?: string;
			written_at?: string;
		}[];
	return { w, d, zone, ended, lines, page: admin.page };
}

const message = (pane: Locator, who: "user" | "assistant", text: string) =>
	pane.locator(`.items .msg.${who}`).filter({ hasText: text });
const toolCall = (pane: Locator, text: string) =>
	pane.locator(".items details.tool").filter({ hasText: text });
const turnEnd = (pane: Locator) => pane.locator(".items .result");

describe("when each chat item happened (FOX-219)", () => {
	test("my message, Claude's reply, a tool call and the turn's end each show their time: HH:MM today, with the date on an earlier day [FOX-219 AC1]", async () => {
		const { zone, ended, page } = await start();
		const turn = (name: string, at: number) => [
			chatLine.user(`${name} question`, at),
			chatLine.tool(`toolu_${name}`, `echo ${name}`, at + 2 * MIN),
			chatLine.toolResult(`toolu_${name}`, `${name} out`, at + 5 * MIN),
			chatLine.reply(`${name} answer`, at + 7 * MIN),
			chatLine.result(at + 9 * MIN),
		];
		const today = Date.now() - 40 * MIN;
		const earlier = today - 3 * DAY;
		const pane = await openChat(
			page,
			await ended("two days", [
				...turn("older", earlier),
				...turn("newer", today),
			]),
		);
		assert.match(zone.text(today), /^\d\d:\d\d$/);
		assert.match(zone.text(earlier), /^(\d{4}\/)?\d+\/\d+ \d\d:\d\d$/);
		for (const [i, name, at] of [
			[0, "older", earlier],
			[1, "newer", today],
		] as const) {
			const shows = (item: Locator, ms: number, what: string) =>
				showsTime(item, [zone.text(ms)], `the ${name} ${what}`);
			await shows(message(pane, "user", `${name} question`), at, "message");
			await shows(
				toolCall(pane, `echo ${name}`),
				at + 2 * MIN,
				"tool call (its start, not its result's time)",
			);
			await shows(
				message(pane, "assistant", `${name} answer`),
				at + 7 * MIN,
				"reply",
			);
			await shows(turnEnd(pane).nth(i), at + 9 * MIN, "end of the turn");
		}
	});

	test("the time shown while a turn runs is when it happened, not when the page got it, and a reload keeps it [FOX-219 AC2]", async () => {
		const { d, zone, lines, page } = await start();
		const id = await gateChat(d, "nova", "claude", "hello");
		let pane = await openChat(page, id);
		await turnEnd(pane).first().waitFor({ timeout: 10_000 });
		const past = Date.now() - 25 * MIN;
		await grokSend(
			page,
			[
				"look around",
				emitText([
					chatLine.reply("looking now", past),
					chatLine.tool("toolu_past", "ls past", past + 3 * MIN),
					chatLine.toolResult("toolu_past", "nothing", past + 6 * MIN),
				]),
				"SLEEP 6000",
			].join("\n"),
		);
		const emitted = async () => {
			await showsTime(
				message(pane, "assistant", "looking now"),
				[zone.text(past)],
				"the reply of 25 minutes ago",
			);
			await showsTime(
				toolCall(pane, "ls past"),
				[zone.text(past + 3 * MIN)],
				"the tool call of 22 minutes ago",
			);
		};
		await emitted();
		assert.equal(await turnEnd(pane).count(), 1, "live: the turn still runs");
		await turnEnd(pane).nth(1).waitFor({ timeout: 15_000 });

		// What claude wrote just now: the times are its lines' own.
		const all = await lines(id);
		const at = (type: string) => {
			const l = all.findLast((o) => o.type === type);
			const t = l?.timestamp ?? l?.written_at;
			assert.ok(t, `the last ${type} line has a time`);
			return [zone.text(Date.parse(t))];
		};
		const asked = all.findLast(
			(o) => o.type === "user" && JSON.stringify(o).includes("look around"),
		)?.timestamp;
		assert.ok(asked, "the message's line has a time");
		const own = async () => {
			await showsTime(
				message(pane, "user", "look around"),
				[zone.text(Date.parse(asked))],
				"my message",
			);
			await showsTime(
				message(pane, "assistant", "echo: look around"),
				at("assistant"),
				"the last reply",
			);
			await showsTime(turnEnd(pane).nth(1), at("result"), "the turn's end");
		};
		await own();
		await page.reload();
		pane = await openChat(page, id);
		await emitted();
		await own();
	});

	test("lines with no recorded time show none and the chat reads as before; a dated reply among them shows its own [FOX-219 AC6]", async () => {
		const { zone, ended, page } = await start();
		const at = Date.now() - 30 * MIN;
		const pane = await openChat(
			page,
			await ended("old log", [
				chatLine.user("old question"),
				chatLine.tool("toolu_old", "echo old"),
				chatLine.toolResult("toolu_old", "old out"),
				chatLine.reply("old answer"),
				chatLine.result(),
				chatLine.reply("dated answer", at),
			]),
		);
		await showsTime(
			message(pane, "assistant", "dated answer"),
			[zone.text(at)],
			"the dated reply",
		);
		for (const [what, item] of [
			["message", message(pane, "user", "old question")],
			["tool call", toolCall(pane, "echo old")],
			["reply", message(pane, "assistant", "old answer")],
			["end of the turn", turnEnd(pane)],
		] as const) {
			assert.ok(await item.isVisible(), `the undated ${what} shows`);
			assert.deepEqual(await timesIn(item), [], `no time on the ${what}`);
			assert.doesNotMatch(
				(await item.allInnerTexts()).join(),
				/invalid|NaN|undefined|1970|\d\d:\d\d/i,
				`the undated ${what}`,
			);
		}
		assert.match((await turnEnd(pane).allInnerTexts()).join(), /Done · 4s/);
	});

	test("a chat left open past midnight: what happened the day before gets its date [FOX-219 AC1]", async () => {
		const { zone, ended, page } = await start();
		const at = Date.now() - 30 * MIN;
		const id = await ended("overnight", [chatLine.reply("late answer", at)]);
		await page.clock.install();
		const pane = await openChat(page, id);
		const item = message(pane, "assistant", "late answer");
		await showsTime(item, [zone.text(at)], "the reply, the same day");
		await page.clock.setSystemTime(Date.now() + DAY);
		await page.evaluate(() =>
			document.dispatchEvent(new Event("visibilitychange")),
		);
		await waitFor(
			async () =>
				/^(\d{4}\/)?\d+\/\d+ \d\d:\d\d$/.test((await timesIn(item))[0]) &&
				(await timesIn(item))[0].endsWith(` ${zone.text(at)}`),
			"the reply's date, the day after",
			5000,
		);
	});
});

describe("no output for … in the status line (FOX-219)", () => {
	test('a tool silent for over a minute: "no output for" and its growing length follow the action and its seconds, go on after a reload, and are gone at the next line; never while a question waits [FOX-219 AC3] [FOX-219 AC4]', async () => {
		const { d, page } = await start();
		const asking = await gateChat(d, "nova", "claude", "ASK");
		const id = await gateChat(d, "nova", "claude", "hello");
		let pane = await openChat(page, id);
		await turnEnd(pane).first().waitFor({ timeout: 10_000 });
		// Seconds of the turn: any line at all restarts the count, the undated
		// thinking_tokens at 20 too, so the silence is a minute long at 80.
		await grokSend(
			page,
			[
				atLine(20_000, {
					type: "system",
					subtype: "thinking_tokens",
					estimated_tokens: 50,
					estimated_tokens_delta: 50,
				}),
				atLine(105_000, {
					type: "tool_progress",
					tool_use_id: "toolu_x-heartbeat-0",
					tool_name: "Bash",
					parent_tool_use_id: null,
					elapsed_time_seconds: 105,
					heartbeat: true,
				}),
				"TOOLS 1 118000",
			].join("\n"),
		);
		await waitFor(
			async () => (await statusLine(pane)).running !== undefined,
			"Running Bash in the status line",
			10_000,
		);

		type Shown = Awaited<ReturnType<typeof statusLine>>;
		/** Polls until the silence shows; fails once Bash has run `limit` seconds. */
		const untilSilent = async (limit: number): Promise<Shown> => {
			for (;;) {
				const s = await statusLine(pane);
				if (s.silent !== undefined) return s;
				assert.ok(
					(s.running ?? 0) <= limit,
					`"no output for …" by ${limit}s of Bash; the status line: ${s.text}`,
				);
				await sleep(200);
			}
		};
		/** The silence began 20s after the tool did. */
		const counts = (s: Shown) => {
			const off = (s.running ?? 0) - (s.silent ?? 0);
			assert.ok(
				off >= 18 && off <= 23,
				`counted from the last line: ${s.text}`,
			);
		};
		const first = await untilSilent(87);
		assert.ok((first.silent ?? 0) >= 60, `not before a minute: ${first.text}`);
		assert.ok((first.silent ?? 0) <= 66, `shown once it is one: ${first.text}`);
		counts(first);
		await sleep(3200);
		const later = await statusLine(pane);
		assert.ok(
			(later.silent ?? 0) >= (first.silent ?? 0) + 2,
			`it grows: ${first.text} → ${later.text}`,
		);
		counts(later);

		await page.reload();
		pane = await openChat(page, id);
		const reloaded = await untilSilent(100);
		assert.ok(
			(reloaded.silent ?? 0) >= (later.silent ?? 0),
			`goes on after a reload: ${later.text} → ${reloaded.text}`,
		);
		counts(reloaded);

		// A question has waited all this time, with no output either.
		const tab = await page.context().newPage();
		const askPane = await openChat(tab, asking);
		await askPane.locator("fox-ask-card").waitFor({ timeout: 10_000 });
		await sleep(1500);
		assert.doesNotMatch((await askPane.allInnerTexts()).join(), /no output/i);
		await tab.close();

		let last = await statusLine(pane);
		assert.ok(last.silent !== undefined, `until the next line: ${last.text}`);
		while (last.silent !== undefined) {
			assert.ok(
				(last.running ?? 0) <= 111,
				`gone at the next line (105s): ${last.text}`,
			);
			await sleep(200);
			last = await statusLine(pane);
		}
		assert.ok(
			(last.running ?? 0) >= 104,
			`Bash still runs, and it stayed until the line came: ${last.text}`,
		);
		await sleep(2000);
		assert.equal((await statusLine(pane)).silent, undefined, "stays gone");
		await turnEnd(pane).nth(1).waitFor({ timeout: 30_000 });
	});

	test("a page cut off from the hub claims no silence, however long; once back it counts again from the runner's word [FOX-219 AC3]", async () => {
		const { w, d, page } = await start();
		const id = await gateChat(d, "nova", "claude", "hello");
		await page.clock.install();
		const pane = await openChat(page, id);
		await turnEnd(pane).first().waitFor({ timeout: 10_000 });
		await grokSend(page, "TOOLS 1 40000");
		const running = async () => (await statusLine(pane)).running ?? 0;
		await waitFor(
			async () => (await running()) >= 2,
			"Running Bash in the status line",
			10_000,
		);
		await finishHubReboot(w, async () => {
			await page.locator("fox-app").waitFor();
			// Three minutes pass on the page while the hub is away.
			await page.clock.fastForward(3 * MIN);
			await waitFor(
				async () => (await running()) >= 180,
				"the action's seconds go on",
				10_000,
			);
			const cut = await statusLine(pane);
			assert.equal(cut.silent, undefined, `cut off: ${cut.text}`);
			// The runner refuses commands signed three minutes ahead. This sets
			// the date only: the page's seconds keep the jump.
			await page.clock.setSystemTime(Date.now());
		});
		await waitFor(
			async () => (await statusLine(pane)).silent !== undefined,
			"the silence, known again after the reconnect",
			30_000,
		);
	});
});
