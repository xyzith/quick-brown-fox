/**
 * FOX-219 helpers: the times a chat's items show. The page runs in a zone of
 * its own where it is about noon now (`noonZone`): a time a few minutes ago is
 * still today whatever the hour the tests run at, and a page that used the
 * runner's zone instead of the browser's would show other hours.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { grokPane } from "./grok.ts";
import { waitFor } from "./util.ts";

const MIN = 60_000;
const two = (n: number) => String(n).padStart(2, "0");

/** A browser time zone and the text a time has there. */
export interface ChatZone {
	timezoneId: string;
	/** 13:27 today, 12/4 13:27 on another day of this year, else 2025/12/4 13:27. */
	text(ms: number): string;
}

/** A whole-hour zone where it is about noon, never this machine's own. */
export function noonZone(): ChatZone {
	const now = new Date();
	let hours = 12 - now.getUTCHours();
	if (hours * 60 === -now.getTimezoneOffset()) hours += 1;
	const wall = (ms: number) => new Date(ms + hours * 60 * MIN);
	return {
		// POSIX signs: Etc/GMT-8 is UTC+8.
		timezoneId:
			hours === 0 ? "UTC" : `Etc/GMT${hours > 0 ? "-" : "+"}${Math.abs(hours)}`,
		text(ms) {
			const d = wall(ms);
			const today = wall(Date.now());
			const time = `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
			if (d.toISOString().slice(0, 10) === today.toISOString().slice(0, 10))
				return time;
			const year =
				d.getUTCFullYear() === today.getUTCFullYear()
					? ""
					: `${d.getUTCFullYear()}/`;
			return `${year}${d.getUTCMonth() + 1}/${d.getUTCDate()} ${time}`;
		},
	};
}

/** The text of the times to be seen in `item` (one in a closed fold is not). */
export const timesIn = (item: Locator): Promise<string[]> =>
	item.locator("time").evaluateAll((ts) =>
		ts
			.filter((t) => t.checkVisibility())
			.map((t) => (t.textContent ?? "").trim())
			.filter(Boolean),
	);

/** Waits until `item` shows exactly one time, one of `want`. */
export async function showsTime(item: Locator, want: string[], what: string) {
	await item.waitFor({ timeout: 10_000 });
	let got: string[] = [];
	await waitFor(
		async () => {
			got = await timesIn(item);
			return got.length === 1 && want.includes(got[0]);
		},
		what,
		3000,
	).catch(() =>
		assert.fail(
			`${what} shows ${want.join(" or ")}; its times: ${JSON.stringify(got)}`,
		),
	);
	return got[0];
}

/** An ended session as one that ran before left it: these lines in its out.jsonl. */
export async function endedChat(
	stateDir: string,
	cwd: string,
	title: string,
	lines: readonly object[],
) {
	const id = randomUUID();
	const dir = join(stateDir, "sessions", id);
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, "meta.json"),
		JSON.stringify({ id, cwd, createdAt: new Date().toISOString(), title }),
	);
	await writeFile(
		join(dir, "out.jsonl"),
		lines.map((l) => `${JSON.stringify({ session_id: id, ...l })}\n`).join(""),
	);
	return id;
}

/** undefined for no time: JSON leaves the field out. */
const iso = (ms?: number) =>
	ms === undefined ? undefined : new Date(ms).toISOString();

/** stdout lines as claude writes them; `at` (ms) is their time, none without it. */
export const chatLine = {
	user: (text: string, at?: number) => ({
		type: "user",
		message: { role: "user", content: [{ type: "text", text }] },
		uuid: randomUUID(),
		isReplay: true,
		timestamp: iso(at),
	}),
	reply: (text: string, at?: number) => ({
		type: "assistant",
		message: { role: "assistant", content: [{ type: "text", text }] },
		timestamp: iso(at),
	}),
	tool: (toolId: string, command: string, at?: number) => ({
		type: "assistant",
		message: {
			role: "assistant",
			content: [
				{ type: "tool_use", id: toolId, name: "Bash", input: { command } },
			],
		},
		timestamp: iso(at),
	}),
	toolResult: (toolId: string, content: string, at?: number) => ({
		type: "user",
		message: {
			role: "user",
			content: [{ type: "tool_result", tool_use_id: toolId, content }],
		},
		timestamp: iso(at),
	}),
	result: (at?: number) => ({
		type: "result",
		subtype: "success",
		result: "ok",
		num_turns: 1,
		total_cost_usd: 0.01,
		duration_ms: 4000,
		written_at: iso(at),
	}),
};

/** Fake claude's `AT <ms> <base64>` line. */
export const atLine = (ms: number, line: object) =>
	`AT ${ms} ${Buffer.from(JSON.stringify(line)).toString("base64")}`;

/** Opens session `id`'s chat; its pane. */
export async function openChat(page: Page, id: string): Promise<Locator> {
	await page.goto(`/admin#/chat/${id}`);
	const pane = grokPane(page);
	await pane.waitFor({ timeout: 10_000 });
	return pane;
}

/** Seconds of a 45s / 1m5s text. */
const seconds = (text: string) => {
	const [, m, s] = /^(?:(\d+)m)?(\d+)s$/.exec(text) ?? [];
	return Number(m ?? 0) * 60 + Number(s);
};

/** The status line as shown: Bash's seconds and those without output (undefined: not said). */
export async function statusLine(pane: Locator) {
	const busy = pane.locator("div.busy");
	const text = (await busy.isVisible())
		? (await busy.allInnerTexts()).join("")
		: "";
	const running = /Running Bash · ((?:\d+m)?\d+s)/.exec(text)?.[1];
	const silent = /Running Bash · .*no output for ((?:\d+m)?\d+s)/s.exec(
		text,
	)?.[1];
	// Any other wording or place of it must not pass for "not shown".
	if (/no output/i.test(text) && !silent)
		assert.fail(`"no output for …" after the action and its seconds: ${text}`);
	return {
		text,
		running: running === undefined ? undefined : seconds(running),
		silent: silent === undefined ? undefined : seconds(silent),
	};
}
