import type { GalleryItem, RepoGallery } from "../../../shared/src/index.ts";
import type { Block } from "./markdown.ts";
import { type Term, termsOf } from "./term-list.ts";

export interface Keyword {
	/** The first is the one its card is headed with. */
	names: string[];
	says: () => Block[] | Promise<Block[]>;
	pictures: (() => Promise<Node>)[];
}

export interface Hit {
	from: number;
	to: number;
	keyword: Keyword;
}

const WORD = /[\p{Script=Latin}\p{N}_]/u;
const isWord = (c: string | undefined) => c !== undefined && WORD.test(c);

const cutsWord = (text: string, from: number, to: number) =>
	(isWord(text[from]) && isWord(text[from - 1])) ||
	(isWord(text[to - 1]) && isWord(text[to]));

/** What a text is marked with. Of two keywords with one name, the first given has it. */
export class Dictionary {
	readonly #names: [string, Keyword][];

	constructor(readonly keywords: readonly Keyword[]) {
		const names = new Map<string, Keyword>();
		for (const k of keywords)
			for (const n of k.names) if (n && !names.has(n)) names.set(n, k);
		this.#names = [...names].sort(([a], [b]) => b.length - a.length);
	}

	/** Every keyword in `text`, in its order; where two overlap, the longer one. */
	find(text: string): Hit[] {
		const taken = new Uint8Array(text.length);
		const hits: Hit[] = [];
		for (const [name, keyword] of this.#names) {
			let from = text.indexOf(name);
			while (from >= 0) {
				const to = from + name.length;
				const free = !taken[from] && !taken[to - 1];
				if (free && !cutsWord(text, from, to)) {
					taken.fill(1, from, to);
					hits.push({ from, to, keyword });
					from = text.indexOf(name, to);
				} else from = text.indexOf(name, from + 1);
			}
		}
		return hits.sort((a, b) => a.from - b.from);
	}
}

export const termKeywords = (terms: Term[]): Keyword[] =>
	terms.map(({ names, says }) => ({ names, says: () => says, pictures: [] }));

export const GLOSSARY = "lore/glossary.md";

/** Reads what a card shows, once it is opened. */
export interface CardReads {
	text: (path: string) => Promise<Block[]>;
	picture: (item: GalleryItem) => Promise<Node>;
}

/** A repo's keywords: the terms of its glossary, then its characters with a file under lore/. */
export function repoKeywords(
	{ characters, items }: RepoGallery,
	glossary: Block[],
	read: CardReads,
): Keyword[] {
	const picturesOf = (names: string[]) =>
		items
			.filter((i) => i.keyword !== undefined && names.includes(i.keyword))
			.map((i) => () => read.picture(i));
	return [
		...termKeywords(glossary.flatMap(termsOf)).map((k) => ({
			...k,
			pictures: picturesOf(k.names),
		})),
		...characters.flatMap(({ name, lore, picture }) => {
			if (!lore) return [];
			return {
				names: [name],
				says: async () =>
					(await read.text(lore)).filter((b) => b.t === "p").slice(0, 1),
				pictures: [
					...(picture
						? [
								() =>
									read.picture({ title: "Reference picture", path: picture }),
							]
						: []),
					...picturesOf([name]),
				],
			};
		}),
	];
}
