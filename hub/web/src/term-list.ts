import { type Block, type ListItem, plainText } from "./markdown.ts";

export interface Term {
	names: string[];
	says: Block[];
}

const HEAD = /^\s*(?:[（(]([^（()）]*)[)）])?\s*[：:]\s*/;

function termOf({ c: [first, ...rest] }: ListItem): Term | undefined {
	if (first?.t !== "p") return undefined;
	const [name, ...after] = first.c;
	if (name?.t !== "strong") return undefined;
	const end = after.findIndex((n) => n.t !== "text");
	const texts = end < 0 ? after : after.slice(0, end);
	const text = plainText(texts);
	const head = HEAD.exec(text);
	if (!head) return undefined;
	const names = [plainText(name.c), ...(head[1] ?? "").split(/[、,，]/)]
		.map((n) => n.trim())
		.filter(Boolean);
	const said = text.slice(head[0].length);
	const inlines = after.slice(texts.length);
	if (said) inlines.unshift({ t: "text", v: said });
	return {
		names,
		says: inlines.length ? [{ t: "p", c: inlines }, ...rest] : rest,
	};
}

/** A list whose every item is `- **term**（other name、other name）：explanation`. */
export const isTermList = (b: Block): boolean =>
	b.t === "list" && !b.ordered && b.items.every((i) => termOf(i));

/** The terms of a list; an item in any other form is left out. */
export const termsOf = (b: Block): Term[] =>
	b.t === "list" && !b.ordered ? b.items.flatMap((i) => termOf(i) ?? []) : [];
