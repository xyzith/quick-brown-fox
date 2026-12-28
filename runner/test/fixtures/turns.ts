/**
 * FOX-114: turns and peak context of a session, as its tests build and
 * count them. Assistant lines shaped like claude's (stream-json and the
 * ~/.claude/projects transcript alike): `message.id`, `message.usage`,
 * maybe `parent_tool_use_id` (a subagent's) or `isSidechain`. The fake
 * claude writes them through `EMIT <base64>` lines (`emitText`).
 */

/** claude's per-response usage block. */
export type ApiUsage = {
	input_tokens: number;
	cache_creation_input_tokens: number;
	cache_read_input_tokens: number;
	output_tokens: number;
};

/** A usage block from a tuple: input, cache write, cache read, output. */
export const apiUsage = (
	input: number,
	cacheWrite: number,
	cacheRead: number,
	output: number,
): ApiUsage => ({
	input_tokens: input,
	cache_creation_input_tokens: cacheWrite,
	cache_read_input_tokens: cacheRead,
	output_tokens: output,
});

/** One assistant line of response `id` (usage omitted: a line without one). */
export function assistantLine(
	id: string,
	usage: ApiUsage | undefined,
	o: {
		parent?: string;
		sidechain?: boolean;
		content?: unknown[];
	} = {},
): Record<string, unknown> {
	return {
		type: "assistant",
		...(o.parent !== undefined && { parent_tool_use_id: o.parent }),
		...(o.sidechain !== undefined && { isSidechain: o.sidechain }),
		message: {
			id,
			role: "assistant",
			type: "message",
			model: "claude-test",
			content: o.content ?? [{ type: "text", text: `reply ${id}` }],
			...(usage && { usage }),
		},
	};
}

/** The lines as fake claude `EMIT` lines (one per line, base64 JSON). */
export const emitText = (lines: readonly object[]) =>
	lines
		.map((l) => `EMIT ${Buffer.from(JSON.stringify(l)).toString("base64")}`)
		.join("\n");

type Line = {
	type?: string;
	isSidechain?: boolean;
	parent_tool_use_id?: string | null;
	message?: { id?: string; usage?: Partial<ApiUsage> };
};

/**
 * Turns and peak context per FOX-114 D1: distinct `message.id` of main-line
 * assistant lines with a usage (no subagent's, no sidechain); the peak is
 * the largest input + cache write + cache read of one of them.
 */
export function turnsOf(lines: readonly object[]): {
	turns: number;
	peakContext: number;
} {
	const seen = new Map<string, number>();
	for (const raw of lines as Line[]) {
		const u = raw.message?.usage;
		if (raw.type !== "assistant" || !u || !raw.message?.id) continue;
		if (raw.parent_tool_use_id || raw.isSidechain) continue;
		seen.set(
			raw.message.id,
			(u.input_tokens ?? 0) +
				(u.cache_creation_input_tokens ?? 0) +
				(u.cache_read_input_tokens ?? 0),
		);
	}
	return { turns: seen.size, peakContext: Math.max(0, ...seen.values()) };
}

/** Parsed JSON lines of a .jsonl text (blank lines skipped). */
export const jsonLines = (text: string): object[] =>
	text
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => JSON.parse(l) as object);
