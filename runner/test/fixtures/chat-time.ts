/**
 * Ended sessions written straight to a runner's state dir, line by line as
 * claude writes its stdout, and their chat on the page.
 */
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { grokPane } from "./grok.ts";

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

/** Opens session `id`'s chat; its pane. */
export async function openChat(page: Page, id: string): Promise<Locator> {
	await page.goto(`/admin#/chat/${id}`);
	const pane = grokPane(page);
	await pane.waitFor({ timeout: 10_000 });
	return pane;
}
