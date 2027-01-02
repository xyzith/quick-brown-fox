import type { Block } from "./markdown.ts";

const isTerms = (b: Block) =>
	b.t === "list" &&
	!b.ordered &&
	b.items.every(({ c: [first] }) => {
		if (first?.t !== "p") return false;
		const [term, says] = first.c;
		return (
			term?.t === "strong" && says?.t === "text" && /^\s*[：:]/.test(says.v)
		);
	});

export interface Span {
	from: number;
	to: number;
}

/**
 * Where a report's list of terms (`- **term**：explanation`) is among its
 * blocks, with its heading. None when that form repeats or
 * nothing to read follows.
 */
export function termSpan(blocks: Block[]): Span | undefined {
	const at = blocks.findIndex((b) => b.t === "list");
	if (at < 0 || !isTerms(blocks[at])) return undefined;
	const rest = blocks.slice(at + 1);
	if (rest.some(isTerms) || rest.every((b) => b.t === "h" || b.t === "hr"))
		return undefined;
	const head = blocks[at - 1];
	const titled = head?.t === "h" && head.level > 1;
	return { from: titled ? at - 1 : at, to: at + 1 };
}
