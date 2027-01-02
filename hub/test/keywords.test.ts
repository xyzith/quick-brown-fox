import assert from "node:assert/strict";
import { test } from "node:test";
import type { RepoGallery } from "../../shared/src/index.ts";
import { Dictionary, type Keyword, repoKeywords } from "../web/src/keywords.ts";
import { parseMarkdown } from "../web/src/markdown.ts";
import { isTermList, termsOf } from "../web/src/term-list.ts";

const termsIn = (text: string) => parseMarkdown(text).flatMap(termsOf);
const word = (...names: string[]): Keyword => ({
	names,
	says: () => [],
	pictures: [],
});
const found = (text: string, ...keywords: Keyword[]) =>
	new Dictionary(keywords)
		.find(text)
		.map(({ from, to, keyword }) => [
			from,
			text.slice(from, to),
			keyword.names[0],
		]);

test("a term has its other names and the rest of its entry as explanation", () => {
	assert.deepEqual(
		termsIn(
			"- **Mulch**（cover、 top layer）：keeps *soil* wet\n- **Loam** (earth, dirt): good\n- **Silt**：fine",
		),
		[
			{
				names: ["Mulch", "cover", "top layer"],
				says: [
					{
						t: "p",
						c: [
							{ t: "text", v: "keeps " },
							{ t: "em", c: [{ t: "text", v: "soil" }] },
							{ t: "text", v: " wet" },
						],
					},
				],
			},
			{
				names: ["Loam", "earth", "dirt"],
				says: [{ t: "p", c: [{ t: "text", v: "good" }] }],
			},
			{
				names: ["Silt"],
				says: [{ t: "p", c: [{ t: "text", v: "fine" }] }],
			},
		],
	);
});

test("an entry in another form is no term, and its list no term list", () => {
	const mixed = "- **Mulch**：a cover\n- **Loam** is soil\n- plain";
	assert.deepEqual(
		termsIn(mixed).map((t) => t.names),
		[["Mulch"]],
	);
	assert.equal(isTermList(parseMarkdown(mixed)[0]), false);
	assert.equal(isTermList(parseMarkdown("- **A**（b）：c")[0]), true);
	assert.deepEqual(termsIn("1. **Mulch**：a cover"), []);
});

test("the longer keyword wins wherever two overlap", () => {
	const all = [word("骨架"), word("綁骨架", "rigging"), word("架設")];
	assert.deepEqual(found("綁骨架、骨架，rigging", ...all), [
		[0, "綁骨架", "綁骨架"],
		[4, "骨架", "骨架"],
		[7, "rigging", "綁骨架"],
	]);
	assert.deepEqual(found("綁骨架設", ...all), [[0, "綁骨架", "綁骨架"]]);
});

test("a Latin or numeric edge is marked only as a whole word", () => {
	const usd = word("USD");
	assert.deepEqual(found("USDZ xUSD USD2 USD_A", usd), []);
	assert.deepEqual(
		found("用USD檔, USD-Z (USD)", usd).map(([at]) => at),
		[1, 7, 14],
	);
	assert.deepEqual(found("usd", usd), []);
	assert.equal(found("C++17 and C++", word("C++")).length, 2);
});

test("of two keywords with one name the first given has it", () => {
	const [first, second] = [word("A", "B"), word("B", "C")];
	const hits = new Dictionary([first, second]).find("B C");
	assert.equal(hits[0].keyword, first);
	assert.equal(hits[1].keyword, second);
});

test("a repo's keywords are its glossary's terms and its characters with a file", async () => {
	const read: string[] = [];
	const gallery: RepoGallery = {
		commit: "c0",
		docs: [],
		problems: [],
		characters: [
			{
				id: "ash",
				name: "Ash",
				lore: "lore/characters/ash.md",
				picture: "ash.webp",
			},
			{ id: "elm", name: "Elm" },
		],
		items: [
			{ path: "mulch.webp", title: "A bed", keyword: "cover" },
			{ path: "hat.webp", title: "A hat", keyword: "Ash" },
			{ path: "other.webp", title: "Mulch" },
		],
	};
	const keywords = repoKeywords(
		gallery,
		parseMarkdown("- **Mulch**（cover）：keeps soil wet"),
		{
			text: async () => parseMarkdown("# Ash\n\nA captain.\n\nOld."),
			picture: async ({ path }) => {
				read.push(path);
				return {} as Node;
			},
		},
	);
	assert.deepEqual(
		keywords.map((k) => k.names),
		[["Mulch", "cover"], ["Ash"]],
	);
	assert.deepEqual(read, []);
	for (const k of keywords) for (const p of k.pictures) await p();
	assert.deepEqual(read, ["mulch.webp", "ash.webp", "hat.webp"]);
	assert.deepEqual(await keywords[1].says(), parseMarkdown("A captain."));
});
