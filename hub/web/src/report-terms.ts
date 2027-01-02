import type { Block } from "./markdown.ts";
import { isTermList, termsOf } from "./term-list.ts";

export interface Span {
	from: number;
	to: number;
}

const isPlainTerms = (b: Block) =>
	isTermList(b) && termsOf(b).every(({ names }) => names.length === 1);

/**
 * Where a report's list of terms (`- **term**：explanation`) is among its
 * blocks, with its heading. None when that form repeats or
 * nothing to read follows.
 */
export function termSpan(blocks: Block[]): Span | undefined {
	const at = blocks.findIndex((b) => b.t === "list");
	if (at < 0 || !isTermList(blocks[at])) return undefined;
	const rest = blocks.slice(at + 1);
	// `- **name** (v2): news` has the form of a term with another name too.
	const repeats = isPlainTerms(blocks[at]) ? isPlainTerms : isTermList;
	if (rest.some(repeats) || rest.every((b) => b.t === "h" || b.t === "hr"))
		return undefined;
	const head = blocks[at - 1];
	const titled = head?.t === "h" && head.level > 1;
	return { from: titled ? at - 1 : at, to: at + 1 };
}
