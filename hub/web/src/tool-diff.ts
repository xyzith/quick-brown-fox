/**
 * Edit / Write tool calls → the diff the chat shows (FOX-11). Pure; no DOM.
 *
 * Until the tool_result comes (and when it failed) the diff is guessed from
 * the input: Edit's old_string all removed, new_string all added, Write's
 * content all added, no line numbers. A successful result's
 * tool_use_result carries the real thing: `structuredPatch` (hunks with
 * line numbers), or for a Write that created the file, `content`. It is
 * used only when its `filePath` is the input's path.
 */
import { count, isObj, str } from "./guards.ts";

export interface DiffLine {
	kind: "add" | "del" | "ctx";
	text: string;
	/** Line number in the old / new file, when known. */
	old?: number;
	new?: number;
}
export interface ToolDiff {
	path: string;
	/** Runs of lines; a gap is drawn between them. */
	hunks: DiffLine[][];
	/** Taken from the tool's result (else guessed from its input). */
	fromResult?: true;
	/** The tool failed: nothing was written. */
	unapplied?: true;
	/** Lines left out past DIFF_MAX_LINES. */
	omitted?: number;
}

/** At most this many lines are kept per diff (a huge Write stays cheap). */
export const DIFF_MAX_LINES = 5000;

/** A text's lines (LF or CRLF); a final newline does not start another one. */
function linesOf(s: string): string[] {
	if (s === "") return [];
	const ls = s.split(/\r?\n/);
	if (ls.at(-1) === "") ls.pop();
	return ls;
}

/** The first `n` lines of `hunks` (empty hunks dropped), and how many are left. */
export function takeLines(
	hunks: DiffLine[][],
	n: number,
): { hunks: DiffLine[][]; rest: number } {
	let left = n;
	let rest = 0;
	const kept: DiffLine[][] = [];
	for (const h of hunks) {
		const k = Math.min(h.length, left);
		if (k > 0) kept.push(k < h.length ? h.slice(0, k) : h);
		left -= k;
		rest += h.length - k;
	}
	return { hunks: kept, rest };
}

/** Cap the total line count, counting what was left out. */
function capped(path: string, all: DiffLine[][]): ToolDiff {
	const { hunks, rest } = takeLines(all, DIFF_MAX_LINES);
	return { path, hunks, ...(rest > 0 && { omitted: rest }) };
}

const lines = (kind: DiffLine["kind"], text: string): DiffLine[] =>
	linesOf(text).map((t) => ({ kind, text: t }));

/** Unchanged lines kept around each change of textDiff. */
const CONTEXT = 3;

/** Past this many line pairs textDiff stops looking for common lines. */
const MAX_PAIRS = 4_000_000;

/** The line diff between two texts, with line numbers and some context (FOX-131). */
export function textDiff(path: string, was: string, now: string): ToolDiff {
	const a = linesOf(was);
	const b = linesOf(now);
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
		endA--;
		endB--;
	}
	// common[i][j]: the most lines a[i..endA] and b[j..endB] share in order.
	const width = endB - start + 1;
	const height = endA - start + 1;
	const small = width * height <= MAX_PAIRS;
	const common = new Uint32Array(small ? width * height : 0);
	const at = (i: number, j: number) =>
		common[(i - start) * width + (j - start)] ?? 0;
	if (small)
		for (let i = endA - 1; i >= start; i--)
			for (let j = endB - 1; j >= start; j--)
				common[(i - start) * width + (j - start)] =
					a[i] === b[j]
						? at(i + 1, j + 1) + 1
						: Math.max(at(i + 1, j), at(i, j + 1));
	const all: DiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length || j < b.length) {
		const changed = i >= start && j >= start && (i < endA || j < endB);
		if (!changed || (small && i < endA && j < endB && a[i] === b[j]))
			all.push({ kind: "ctx", text: a[i] as string, old: ++i, new: ++j });
		else if (i < endA && (j >= endB || at(i + 1, j) >= at(i, j + 1)))
			all.push({ kind: "del", text: a[i] as string, old: ++i });
		else all.push({ kind: "add", text: b[j] as string, new: ++j });
	}
	const hunks: DiffLine[][] = [];
	let shownTo = 0;
	for (const [k, l] of all.entries()) {
		if (l.kind === "ctx") continue;
		const from = Math.max(shownTo, k - CONTEXT);
		const to = Math.min(all.length, k + CONTEXT + 1);
		const last = hunks.at(-1);
		if (last && from === shownTo) last.push(...all.slice(from, to));
		else hunks.push(all.slice(from, to));
		shownTo = Math.max(shownTo, to);
	}
	return capped(path, hunks);
}

/** The diff a tool call's input implies, or undefined for other tools. */
export function inputDiff(name: string, input: unknown): ToolDiff | undefined {
	if ((name !== "Edit" && name !== "Write") || !isObj(input)) return undefined;
	const path = str(input.file_path);
	if (path === undefined) return undefined;
	if (name === "Write")
		return capped(path, [lines("add", str(input.content) ?? "")]);
	return capped(path, [
		[
			...lines("del", str(input.old_string) ?? ""),
			...lines("add", str(input.new_string) ?? ""),
		],
	]);
}

const SIGN = { " ": "ctx", "-": "del", "+": "add" } as const;

/** One structuredPatch hunk with its line numbers, or undefined if malformed. */
function hunkLines(h: unknown): DiffLine[] | undefined {
	if (
		!isObj(h) ||
		!count(h.oldStart) ||
		!count(h.newStart) ||
		!Array.isArray(h.lines)
	)
		return undefined;
	let o = h.oldStart;
	let n = h.newStart;
	const out: DiffLine[] = [];
	for (const l of h.lines) {
		if (typeof l !== "string") return undefined;
		// 「\ No newline at end of file」
		if (l.startsWith("\\")) continue;
		// A blank context line may have lost its space.
		const kind = l === "" ? "ctx" : SIGN[l[0] as keyof typeof SIGN];
		if (!kind) return undefined;
		out.push({
			kind,
			text: l.slice(1).replace(/\r$/, ""),
			...(kind !== "add" && { old: o++ }),
			...(kind !== "del" && { new: n++ }),
		});
	}
	return out;
}

/**
 * The diff from a successful tool_result's tool_use_result, when it is for
 * `path` and well formed; else undefined (keep the input's).
 */
export function resultDiff(
	path: string,
	result: unknown,
): ToolDiff | undefined {
	if (!isObj(result) || result.filePath !== path) return undefined;
	const content = str(result.content);
	if (result.type === "create" && content !== undefined) {
		const all = linesOf(content).map(
			(text, i): DiffLine => ({ kind: "add", text, new: i + 1 }),
		);
		return { ...capped(path, [all]), fromResult: true };
	}
	if (!Array.isArray(result.structuredPatch)) return undefined;
	const hunks = result.structuredPatch.map(hunkLines);
	if (hunks.some((h) => !h)) return undefined;
	return { ...capped(path, hunks as DiffLine[][]), fromResult: true };
}

/** The diff once its tool_result came: on success the result's (if usable), on error the input's marked 未套用. */
export function settledDiff(
	d: ToolDiff,
	isError: boolean,
	result: unknown,
): ToolDiff {
	if (isError) return { ...d, unapplied: true };
	return resultDiff(d.path, result) ?? d;
}
