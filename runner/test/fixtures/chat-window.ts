/**
 * FOX-240 helpers: chats many history batches long, and a page that opens
 * them while the test counts what it downloads. A batch is about 400 KB of
 * log lines; the sizes here are several times that, so no test depends on it
 * exactly. Messages carry a label (`note 0001`, tool calls `step 0001`), in
 * order, so what is loaded can be read off the page.
 */
import assert from "node:assert/strict";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { chatLine, openChat } from "./chat-time.ts";
import type { FinishWorld } from "./finish-world.ts";
import { sessionOut } from "./reassign.ts";
import { sleep, waitFor } from "./util.ts";

// ---- the log ----

const four = (n: number) => String(n).padStart(4, "0");
const FILL = "plain words that only take up room in the log and on the page. ";
/** A message's text: its label, then about 1.5 KB. */
const long = (label: string) => `${label} ${FILL.repeat(24)}`;

/** The size of `lines` in the log. */
export const logSize = (lines: readonly object[]) =>
	lines.reduce((n, l) => n + JSON.stringify(l).length + 1, 0);

export const startLine = {
	type: "system",
	subtype: "init",
	model: "claude-test",
	cwd: "/srv/example",
};

export interface Notes {
	lines: object[];
	/** The labels of what the lines show, in order. */
	labels: string[];
}

/**
 * Finished turns of six labelled items (the owner's message, a reply, a Bash
 * call, three replies), numbered from `from`: about 8 KB of log each.
 */
export function noteTurns(turns: number, from = 1): Notes {
	const lines: object[] = [];
	const labels: string[] = [];
	for (let t = 0; t < turns; t++) {
		const at = from + t * 6;
		const name = (i: number) => `note ${four(at + i)}`;
		const step = `step ${four(at + 2)}`;
		const id = `toolu_step${four(at + 2)}`;
		lines.push(
			chatLine.user(long(name(0))),
			chatLine.reply(long(name(1))),
			chatLine.tool(id, `echo ${step}`),
			chatLine.toolResult(id, "ok"),
			chatLine.reply(long(name(3))),
			chatLine.reply(long(name(4))),
			chatLine.reply(long(name(5))),
			chatLine.result(),
		);
		labels.push(name(0), name(1), step, name(3), name(4), name(5));
	}
	return { lines, labels };
}

/** `n` labelled replies in the middle of a turn, numbered from `from`: 1.6 KB each. */
export function noteReplies(n: number, from = 1): Notes {
	const labels = Array.from({ length: n }, (_, i) => `note ${four(from + i)}`);
	return { lines: labels.map((l) => chatLine.reply(long(l))), labels };
}

/** `n` lines claude writes while a tool runs, which show nothing: 0.25 KB each. */
export const progressLines = (n: number): object[] =>
	Array.from({ length: n }, (_, i) => ({
		type: "tool_progress",
		tool_use_id: `toolu_wait-heartbeat-${i}`,
		tool_name: "Bash",
		parent_tool_use_id: null,
		elapsed_time_seconds: 30 * (i + 1),
		heartbeat: true,
		uuid: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
	}));

/** Appends `lines` to a live session's stdout file on NOVA, as if claude wrote them; resolves once the runner has passed them on. */
export async function claudeWrites(
	w: FinishWorld,
	d: DeviceClient,
	id: string,
	lines: readonly object[],
) {
	const before = (await sessionOut(w, "nova", id)).split("\n");
	const last = before.filter((l) => l.trim()).length + lines.length - 1;
	let heard = -1;
	const off = d.on((m) => {
		if (m.type === "session.event" && m.body.sessionId === id)
			heard = Math.max(heard, m.body.seq);
	});
	try {
		await appendFile(
			join(w.paths.nova.stateDir, "sessions", id, "out.jsonl"),
			lines
				.map((l) => `${JSON.stringify({ session_id: id, ...l })}\n`)
				.join(""),
		);
		await waitFor(() => heard >= last, "the runner read the new lines");
	} finally {
		off();
	}
}

// ---- the page ----

/**
 * While `foxHold` is set the page's sockets keep what they receive; clearing
 * it hands it all over in order. A string: the test loader would add helpers
 * the page does not have to a function's text.
 */
const GATE = `(() => {
	const Real = window.WebSocket;
	const kept = [];
	let hold = false;
	Object.defineProperty(window, "foxHold", {
		get: () => hold,
		set(v) {
			hold = v;
			while (!hold && kept.length) {
				const [ws, data] = kept.shift();
				ws.dispatchEvent(new MessageEvent("message", { data }));
			}
		},
	});
	window.WebSocket = class extends Real {
		constructor(...a) {
			super(...a);
			this.addEventListener("message", (e) => {
				if (!hold) return;
				e.stopImmediatePropagation();
				kept.push([this, e.data]);
			});
		}
	};
})()`;

/** One open chat in the page, what it downloaded and what it shows. */
export class ChatWindow {
	readonly page: Page;
	pane!: Locator;
	#frames: string[] = [];
	#gated = false;

	constructor(page: Page) {
		this.page = page;
		page.on("websocket", (ws) =>
			ws.on("framereceived", ({ payload }) => {
				this.#frames.push(payload.toString());
			}),
		);
	}

	/** Leaves the app, so its socket closes: what happens now is only history to the next open(). */
	leave() {
		return this.page.goto("about:blank");
	}

	/** Loads the page afresh on session `id`'s chat and waits until it stopped loading. */
	async open(id: string) {
		if (!this.#gated) await this.page.addInitScript(GATE);
		this.#gated = true;
		await this.leave();
		this.#frames = [];
		this.pane = await openChat(this.page, id);
		await waitFor(
			async () => (await this.items.locator(".msg").count()) > 0,
			"the chat shows a message",
			15_000,
		);
		await this.settled();
	}

	get items() {
		return this.pane.locator(".items");
	}

	/** Characters received over the page's sockets since open(). */
	received = () => this.#frames.reduce((n, f) => n + f.length, 0);
	/** Whether any frame since open() holds `text`. */
	downloaded = (text: string) => this.#frames.some((f) => f.includes(text));

	/** Waits until the page downloads nothing to speak of for 0.7 s. */
	async settled() {
		for (const end = performance.now() + 30_000; ; ) {
			const was = this.received();
			await sleep(700);
			if (this.received() - was < 5000) return;
			assert.ok(performance.now() < end, "the page stops downloading");
		}
	}

	/** The labels of the messages and tool calls on the page, in page order. */
	labels = (): Promise<string[]> =>
		this.items
			.locator(".msg, details.tool")
			.evaluateAll((els) =>
				els.flatMap(
					(e) => /(?:note|step) \d{4}/.exec(e.textContent ?? "")?.[0] ?? [],
				),
			);

	item = (label: string) =>
		this.items.locator(".msg, details.tool").filter({ hasText: label });

	/** How many notices on the page (session started, message too big) say `text`. */
	notices = (text: string) =>
		this.items.locator(".meta").filter({ hasText: text }).count();

	/** Where the scroll box is: px from the top, px left below, and its heights. */
	scroll = () =>
		this.items.evaluate((b) => ({
			top: b.scrollTop,
			below: b.scrollHeight - b.clientHeight - b.scrollTop,
			height: b.clientHeight,
			full: b.scrollHeight,
		}));

	/** Turns the wheel over the chat (at its left edge, where nothing inside scrolls), as the owner does. */
	async wheel(dy: number) {
		const b = await this.items.boundingBox();
		assert.ok(b, "the chat is on the page");
		await this.page.mouse.move(b.x + 5, b.y + b.height / 2);
		await this.page.mouse.wheel(0, dy);
		await this.still();
	}

	/** Waits until the box has stopped scrolling. */
	still = () =>
		waitFor(async () => {
			const a = await this.scroll();
			await sleep(60);
			const b = await this.scroll();
			return a.top === b.top && a.full === b.full;
		}, "the chat stopped scrolling");

	/** Wheels up until `done`; fails with `what` once a long while has not got there. */
	async wheelUpUntil(done: () => Promise<boolean>, what: string) {
		for (const end = performance.now() + 60_000; !(await done()); ) {
			assert.ok(
				performance.now() < end,
				`${what}; the first item is ${(await this.labels())[0]}`,
			);
			await this.wheel(-6000);
		}
	}

	/** Wheels down to the end of the chat. */
	async wheelToBottom() {
		await waitFor(async () => {
			await this.wheel(20_000);
			return (await this.scroll()).below < 2;
		}, "the chat scrolled to its end");
	}

	/** Holds back what the page receives (its requests still go out), or hands it over. */
	hold = (on: boolean) =>
		this.page.evaluate((v) => {
			(window as unknown as { foxHold: boolean }).foxHold = v;
		}, on);

	/** The message whose first line is on screen, nearest the box's top: its label and where it is. */
	async inView(): Promise<{ label: string; top: number }> {
		const box = await this.items.boundingBox();
		assert.ok(box);
		const seen = await this.items.locator(".msg, details.tool").evaluateAll(
			(els, { y, h }) =>
				els
					.map((e) => ({
						label: /(?:note|step) \d{4}/.exec(e.textContent ?? "")?.[0] ?? "",
						top: e.getBoundingClientRect().top,
					}))
					.filter((e) => e.label && e.top >= y && e.top < y + h),
			{ y: box.y, h: box.height },
		);
		assert.ok(seen[0], "a message starts on the screen");
		return seen[0];
	}

	/** The top of `label`'s item, as painted. */
	topOf = (label: string): Promise<number> =>
		this.item(label).evaluate(
			(e) =>
				new Promise<number>((r) =>
					requestAnimationFrame(() =>
						requestAnimationFrame(() => r(e.getBoundingClientRect().top)),
					),
				),
		);

	/** `was` is still where it was on the screen. */
	async unmoved(was: { label: string; top: number }, when: string) {
		const top = await this.topOf(was.label);
		assert.ok(
			Math.abs(top - was.top) <= 2,
			`${was.label} stays in place ${when}: its top went from ${was.top} to ${top}`,
		);
	}
}
