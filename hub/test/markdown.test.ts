import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	type Block,
	type Inline,
	parseInline,
	parseMarkdown,
	safeHref,
} from "../web/src/markdown.ts";

const text = (v: string): Inline => ({ t: "text", v });
const p = (...c: Inline[]): Block => ({ t: "p", c });

describe("markdown inlines", () => {
	test("emphasis, strong, del, code", () => {
		assert.deepEqual(parseInline("a **b** *c* ~~d~~ `e`"), [
			text("a "),
			{ t: "strong", c: [text("b")] },
			text(" "),
			{ t: "em", c: [text("c")] },
			text(" "),
			{ t: "del", c: [text("d")] },
			text(" "),
			{ t: "code", v: "e" },
		]);
		assert.deepEqual(parseInline("***x***"), [
			{ t: "strong", c: [{ t: "em", c: [text("x")] }] },
		]);
		assert.deepEqual(parseInline("*a **b***"), [
			{ t: "em", c: [text("a "), { t: "strong", c: [text("b")] }] },
		]);
	});

	test("CJK next to the delimiters still counts", () => {
		assert.deepEqual(parseInline("這是**粗體**的"), [
			text("這是"),
			{ t: "strong", c: [text("粗體")] },
			text("的"),
		]);
	});

	test("snake_case, 2 * 3 * 4 and escapes are not emphasis", () => {
		assert.deepEqual(parseInline("snake_case_name"), [text("snake_case_name")]);
		assert.deepEqual(parseInline("2 * 3 * 4"), [text("2 * 3 * 4")]);
		assert.deepEqual(parseInline("\\*lit\\* \\_x\\_"), [text("*lit* _x_")]);
		assert.deepEqual(parseInline("**open only"), [text("**open only")]);
	});

	test("code spans keep their content literal", () => {
		assert.deepEqual(parseInline("`**x** [a](b) <i>`"), [
			{ t: "code", v: "**x** [a](b) <i>" },
		]);
		assert.deepEqual(parseInline("``a ` b``"), [{ t: "code", v: "a ` b" }]);
		assert.deepEqual(parseInline("**a `**` b**"), [
			{ t: "strong", c: [text("a "), { t: "code", v: "**" }, text(" b")] },
		]);
		assert.deepEqual(parseInline("`open"), [text("`open")]);
	});

	test("links: only http(s) and mailto become links", () => {
		assert.deepEqual(parseInline("[x](https://a.example/p?q=(1))"), [
			{ t: "link", href: "https://a.example/p?q=(1)", c: [text("x")] },
		]);
		assert.deepEqual(parseInline('[x](<https://a.example/a b> "t")'), [
			text("x"),
		]);
		assert.deepEqual(parseInline("[x](javascript:alert(1))"), [text("x")]);
		assert.deepEqual(parseInline("<javascript:alert(1)>"), [
			text("<javascript:alert(1)>"),
		]);
		assert.deepEqual(parseInline("see https://e.example/a)."), [
			text("see "),
			{
				t: "link",
				href: "https://e.example/a",
				c: [text("https://e.example/a")],
			},
			text(")."),
		]);
		// A bare URL stops at full-width punctuation and CJK text.
		assert.deepEqual(
			parseInline("見 https://x.example/a。下一句（https://y.example/b）"),
			[
				text("見 "),
				{
					t: "link",
					href: "https://x.example/a",
					c: [text("https://x.example/a")],
				},
				text("。下一句（"),
				{
					t: "link",
					href: "https://y.example/b",
					c: [text("https://y.example/b")],
				},
				text("）"),
			],
		);
		for (const bad of [
			"javascript:x",
			" JAVASCRIPT:x",
			"data:text/html,x",
			"vbscript:x",
			"/rel",
			"//host/x",
			"https:/x",
			"http://a b",
			"https://a\u0000b",
		])
			assert.equal(safeHref(bad), undefined, bad);
		for (const ok of ["https://a.example", "HTTP://a", "mailto:a@b"])
			assert.equal(safeHref(ok), ok);
	});

	test("images become link text; unsafe ones stay as typed", () => {
		assert.deepEqual(parseInline("![a](https://e.example/x.png)"), [
			{
				t: "link",
				href: "https://e.example/x.png",
				image: true,
				c: [text("Image: a")],
			},
		]);
		assert.deepEqual(parseInline("![a](javascript:x)"), [
			text("![a](javascript:x)"),
		]);
	});

	test("raw HTML is text", () => {
		assert.deepEqual(parseInline("<b>x</b> <img src=x onerror=y>"), [
			text("<b>x</b> <img src=x onerror=y>"),
		]);
	});
});

describe("markdown blocks", () => {
	test("headings, rule, quote, paragraph line breaks", () => {
		assert.deepEqual(parseMarkdown("## T ##\n\n---\n> q\n> r\n\na\nb"), [
			{ t: "h", level: 2, c: [text("T")] },
			{ t: "hr" },
			{ t: "quote", c: [p(text("q"), { t: "br" }, text("r"))] },
			p(text("a"), { t: "br" }, text("b")),
		]);
		assert.deepEqual(parseMarkdown("#tag"), [p(text("#tag"))]);
		assert.deepEqual(parseMarkdown("# C# ##"), [
			{ t: "h", level: 1, c: [text("C#")] },
		]);
	});

	test("fences: language, unclosed runs to the end, inside a list item", () => {
		assert.deepEqual(parseMarkdown("```js\n<b>*x*</b>\n```"), [
			{ t: "code", lang: "js", v: "<b>*x*</b>" },
		]);
		assert.deepEqual(parseMarkdown("~~~\na\n\nb"), [
			{ t: "code", v: "a\n\nb" },
		]);
		assert.deepEqual(parseMarkdown("- step\n  ```\n  run\n  ```\n- next"), [
			{
				t: "list",
				ordered: false,
				items: [
					{ c: [p(text("step")), { t: "code", v: "run" }] },
					{ c: [p(text("next"))] },
				],
			},
		]);
	});

	test("lists: nested, ordered with a start, tasks", () => {
		assert.deepEqual(parseMarkdown("3. a\n   - b\n4. c\n\n- [ ] t\n- [x] u"), [
			{
				t: "list",
				ordered: true,
				start: 3,
				items: [
					{
						c: [
							p(text("a")),
							{ t: "list", ordered: false, items: [{ c: [p(text("b"))] }] },
						],
					},
					{ c: [p(text("c"))] },
				],
			},
			{
				t: "list",
				ordered: false,
				items: [
					{ task: "open", c: [p(text("t"))] },
					{ task: "done", c: [p(text("u"))] },
				],
			},
		]);
		// Two-space nesting under "1." (common in replies) still nests.
		const [ol] = parseMarkdown("1. a\n  - b\n2. c") as Extract<
			Block,
			{ t: "list" }
		>[];
		assert.equal(ol.items.length, 2);
		assert.equal(ol.items[0].c[1].t, "list");
	});

	test("tables: alignment, escaped pipes, short rows padded", () => {
		assert.deepEqual(
			parseMarkdown("| a | b | c |\n|:-|:-:|-:|\n| `x\\|y` | 2 |\nafter"),
			[
				{
					t: "table",
					align: ["left", "center", "right"],
					head: [[text("a")], [text("b")], [text("c")]],
					rows: [[[{ t: "code", v: "x|y" }], [text("2")], []]],
				},
				p(text("after")),
			],
		);
		// A delimiter row that does not match the header: not a table.
		assert.equal(parseMarkdown("a | b\n|-|-|-|")[0].t, "p");
	});

	test("hostile input returns fast", () => {
		const cpuMs = (s: string) => {
			const from = process.cpuUsage();
			parseMarkdown(s);
			const { user, system } = process.cpuUsage(from);
			return (user + system) / 1000;
		};
		const inputs: ((size: number) => string)[] = [
			(n) => "*".repeat(50000 * n),
			(n) => "[".repeat(50000 * n),
			(n) => "]".repeat(50000 * n),
			(n) => ">".repeat(50000 * n),
			(n) => "`".repeat(50000 * n),
			(n) => "*a ".repeat(20000 * n),
			(n) => "_a ".repeat(20000 * n) + "_".repeat(20000 * n),
			(n) => "**a ".repeat(10000 * n) + "**".repeat(10000 * n),
			(n) => "[a](".repeat(20000 * n),
			(n) => "<".repeat(50000 * n),
			(n) => `\`\`\`${" ".repeat(50000 * n)}\``,
			(n) => `# a${" ".repeat(50000 * n)}b`,
			(n) => `a|b\n-${" ".repeat(50000 * n)}x`,
			(n) => `\` ${"a".repeat(50000 * n)}\``,
			(n) => `1.${" ".repeat(50000 * n)}x`,
			(n) => `${"- ".repeat(5000 * n)}x`,
			(n) => "  - x\n".repeat(5000 * n),
			(n) => `| a |\n|-|\n${"| b |\n".repeat(20000 * n)}`,
		];
		for (const input of inputs) {
			const eighth = input(1 / 8);
			const full = input(1);
			// Not timed: the first parse of a shape also pays for its compilation.
			parseMarkdown(eighth);
			// 8 times the input takes about 8 times the CPU, 64 times if quadratic.
			const limit = 24 * cpuMs(eighth) + 250;
			const took = cpuMs(full);
			assert.ok(
				took < limit,
				`${full.slice(0, 8)}… too slow: ${took} ms of CPU, limit ${limit}`,
			);
		}
	});
});
