/**
 * Markdown for assistant messages (FOX-20): a small GFM subset parsed to
 * a tree, then built with createElement and text nodes. The text is
 * untrusted (a transcript): raw HTML stays text, never an element; links
 * only for http(s) / mailto, opening a new tab; images become links (an
 * <img> would fetch on its own). Nothing here parses HTML, so a parse
 * that goes wrong can only misplace text, never make markup.
 *
 * Supported: ATX headings, paragraphs (a newline is a line break), fenced
 * code, block quotes, bullet / ordered / task lists, tables, rules,
 * **strong**, *em*, ~~del~~, `code`, [links](url), ![images](url), <url>
 * and bare http(s) URLs, backslash escapes. Not: setext headings, indented
 * code, reference links, HTML entities (shown as typed).
 */
import { el } from "./dom.ts";

export type Inline =
	| { t: "text"; v: string }
	| { t: "code"; v: string }
	| { t: "br" }
	| { t: "em" | "strong" | "del"; c: Inline[] }
	| { t: "link"; href: string; c: Inline[]; image?: boolean };

export type Align = "left" | "center" | "right" | undefined;

export type ListItem = { task?: "open" | "done"; c: Block[] };

export type Block =
	| { t: "p"; c: Inline[] }
	| { t: "h"; level: number; c: Inline[] }
	| { t: "code"; lang?: string; v: string }
	| { t: "quote"; c: Block[] }
	| { t: "list"; ordered: boolean; start?: number; items: ListItem[] }
	| { t: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] }
	| { t: "hr" };

/** Deeper quotes / lists than this are shown as text. */
const MAX_DEPTH = 16;

/** The only link targets that become <a>: absolute http(s) and mailto. */
export function safeHref(raw: string): string | undefined {
	const s = raw.trim();
	// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
	if (/[\s\u0000-\u001f\u007f]/.test(s)) return undefined;
	return /^(https?:\/\/[^/]|mailto:.)/i.test(s) ? s : undefined;
}

// ---- blocks ----

// Line patterns are written so no line can make them backtrack; the
// trailing parts (fence info, closing #s) are cut with string operations.
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t](.*))?$/;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const LIST = /^( {0,3})([-+*]|\d{1,9}[.)])([ \t]+|$)(.*)$/;

const FENCE = {
	exec(l: string): [string, string, string] | undefined {
		const m = FENCE_RE.exec(l);
		if (!m) return undefined;
		const info = m[2].trim();
		if (m[1][0] === "`" && info.includes("`")) return undefined;
		return [m[0], m[1], info];
	},
	test(l: string) {
		return this.exec(l) !== undefined;
	},
};

const HEADING = {
	exec(l: string): [string, string, string] | undefined {
		const m = HEADING_RE.exec(l);
		if (!m) return undefined;
		let t = (m[2] ?? "").trim();
		// An optional closing run of #s, after a space (or alone).
		let k = t.length;
		while (k > 0 && t[k - 1] === "#") k--;
		if (k < t.length && (k === 0 || t[k - 1] === " " || t[k - 1] === "\t"))
			t = t.slice(0, k).trimEnd();
		return [m[0], m[1], t];
	},
	test(l: string) {
		return this.exec(l) !== undefined;
	},
};

const DELIM_ROW = {
	test(l: string): boolean {
		if (!/^ {0,3}[|:\- \t]*$/.test(l) || !l.includes("-")) return false;
		return cells(l).every((c) => /^:?-+:?$/.test(c));
	},
};

const blank = (l: string) => /^[ \t]*$/.test(l);

function expandTabs(l: string): string {
	return l.includes("\t")
		? l.replace(/^\t+/, (m) => "    ".repeat(m.length))
		: l;
}

/** Split a table row on unescaped pipes; `\|` stays as `|` in the cell. */
function cells(line: string): string[] {
	let s = line.trim();
	if (s.startsWith("|")) s = s.slice(1);
	if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
	const out: string[] = [];
	let cur = "";
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (ch === "\\" && s[i + 1] === "|") {
			cur += "|";
			i++;
		} else if (ch === "|") {
			out.push(cur.trim());
			cur = "";
		} else cur += ch;
	}
	out.push(cur.trim());
	return out;
}

function isTableStart(lines: string[], i: number): boolean {
	const head = lines[i];
	const delim = lines[i + 1];
	if (delim === undefined || !head.includes("|") || !DELIM_ROW.test(delim))
		return false;
	return cells(head).length === cells(delim).length;
}

/** A line that ends a paragraph (other than a blank one). */
function interrupts(lines: string[], i: number): boolean {
	const l = lines[i];
	if (FENCE.test(l) || HEADING.test(l) || HR.test(l) || QUOTE.test(l))
		return true;
	const m = LIST.exec(l);
	if (m && m[4].trim() !== "" && (!/\d/.test(m[2]) || /^1[.)]/.test(m[2])))
		return true;
	return isTableStart(lines, i);
}

function parseBlocks(lines: string[], depth: number): Block[] {
	const out: Block[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		if (blank(line)) {
			i++;
			continue;
		}
		const fence = FENCE.exec(line);
		if (fence) {
			const mark = fence[1];
			const indent = line.length - line.trimStart().length;
			const body: string[] = [];
			const close = new RegExp(`^ {0,3}${mark[0]}{${mark.length},}[ \\t]*$`);
			i++;
			while (i < lines.length) {
				const l = lines[i];
				if (close.test(l)) {
					i++;
					break;
				}
				body.push(l.replace(new RegExp(`^ {0,${indent}}`), ""));
				i++;
			}
			const lang = fence[2].split(/[ \t]/)[0];
			out.push({ t: "code", v: body.join("\n"), ...(lang ? { lang } : {}) });
			continue;
		}
		const h = HEADING.exec(line);
		if (h) {
			out.push({ t: "h", level: h[1].length, c: parseInline(h[2] ?? "") });
			i++;
			continue;
		}
		if (HR.test(line)) {
			out.push({ t: "hr" });
			i++;
			continue;
		}
		if (QUOTE.test(line) && depth < MAX_DEPTH) {
			const inner: string[] = [];
			while (i < lines.length && !blank(lines[i])) {
				const q = QUOTE.exec(lines[i]);
				// Lazy continuation: a plain line goes on the quote's paragraph.
				if (!q && interrupts(lines, i)) break;
				inner.push(q ? q[1] : lines[i]);
				i++;
			}
			out.push({ t: "quote", c: parseBlocks(inner, depth + 1) });
			continue;
		}
		const li = LIST.exec(line);
		if (li && depth < MAX_DEPTH) {
			i = parseList(lines, i, depth, out);
			continue;
		}
		if (isTableStart(lines, i)) {
			const head = cells(line);
			const align: Align[] = cells(lines[i + 1]).map((c) =>
				c.startsWith(":") && c.endsWith(":")
					? "center"
					: c.endsWith(":")
						? "right"
						: c.startsWith(":")
							? "left"
							: undefined,
			);
			i += 2;
			const rows: Inline[][][] = [];
			while (i < lines.length && !blank(lines[i]) && lines[i].includes("|")) {
				const r = cells(lines[i]);
				rows.push(head.map((_, k) => parseInline(r[k] ?? "")));
				i++;
			}
			out.push({ t: "table", align, head: head.map(parseInline), rows });
			continue;
		}
		const para: string[] = [line.trim()];
		i++;
		while (i < lines.length && !blank(lines[i]) && !interrupts(lines, i)) {
			para.push(lines[i].trim());
			i++;
		}
		out.push({ t: "p", c: parseInline(para.join("\n")) });
	}
	return out;
}

/** Parses the list starting at line `i` into `out`; returns the next line. */
function parseList(
	lines: string[],
	i: number,
	depth: number,
	out: Block[],
): number {
	const first = LIST.exec(lines[i]) as RegExpExecArray;
	const ordered = /\d/.test(first[2]);
	const kind = ordered ? first[2].slice(-1) : first[2];
	const list: Extract<Block, { t: "list" }> = { t: "list", ordered, items: [] };
	if (ordered) {
		const n = Number.parseInt(first[2], 10);
		if (n !== 1) list.start = n;
	}
	while (i < lines.length) {
		const m = LIST.exec(lines[i]);
		if (!m) break;
		const k = /\d/.test(m[2]) ? m[2].slice(-1) : m[2];
		if (/\d/.test(m[2]) !== ordered || k !== kind) break;
		const gap = m[3].length > 4 || m[4] === "" ? 1 : m[3].length;
		const indent = m[1].length + m[2].length + gap;
		const body: string[] = [m[4]];
		i++;
		let lastBlank = false;
		while (i < lines.length) {
			const l = expandTabs(lines[i]);
			if (blank(l)) {
				body.push("");
				lastBlank = true;
				i++;
				continue;
			}
			const lead = l.length - l.trimStart().length;
			if (lead >= indent || (lead > m[1].length && LIST.test(l))) {
				body.push(l.slice(Math.min(lead, indent)));
			} else if (!lastBlank && !LIST.test(l) && !interrupts(lines, i)) {
				body.push(l.trim()); // lazy continuation of the item's paragraph
			} else break;
			lastBlank = false;
			i++;
		}
		while (body.length && body[body.length - 1] === "") body.pop();
		const item: ListItem = { c: [] };
		const task = /^\[([ xX])\](?:[ \t]+|$)/.exec(body[0]);
		if (task) {
			item.task = task[1] === " " ? "open" : "done";
			body[0] = body[0].slice(task[0].length);
		}
		item.c = parseBlocks(body, depth + 1);
		list.items.push(item);
		if (lastBlank && i < lines.length && !LIST.test(lines[i])) break;
	}
	out.push(list);
	return i;
}

export function parseMarkdown(text: string): Block[] {
	return parseBlocks(text.replace(/\r\n?/g, "\n").split("\n"), 0);
}

// ---- inlines ----

const PUNCT = /[!-/:-@[-`{-~]/;
const SPACE = /\s/u;
const WORD = /[\p{L}\p{N}]/u;

/** Sorted ascending; first index with a[k] >= x. */
function lowerBound(a: number[], x: number): number {
	let lo = 0;
	let hi = a.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (a[mid] < x) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** Nested emphasis deeper than this stays as typed. */
const MAX_INLINE_DEPTH = 24;
/** Closing runs tried per opener before giving up on it. */
const MAX_CLOSER_TRIES = 64;

/**
 * One pass over a paragraph's text. Code spans, brackets and emphasis
 * closers are indexed up front, so lookups are binary searches and no input
 * makes this quadratic.
 */
class InlineParser {
	readonly s: string;
	/** Escaped by a backslash before it. */
	readonly esc: boolean[] = [];
	/** Code span start → index just past its closing backticks. */
	readonly code = new Map<number, number>();
	/** `[` → its `]` (outside code spans). */
	readonly bracket = new Map<number, number>();
	/** Run starts of `*` / `_` / `~` that can close (outside code spans). */
	readonly closers = new Map<string, number[]>();

	constructor(s: string) {
		this.s = s;
		const ticks = new Map<number, number[]>();
		const runs: [number, number][] = [];
		for (let i = 0; i < s.length; i++) {
			if (this.esc[i]) continue;
			const ch = s[i];
			if (ch === "\\" && i + 1 < s.length && PUNCT.test(s[i + 1])) {
				this.esc[i + 1] = true;
				continue;
			}
			if (ch !== "`") continue;
			const len = this.run(i, s.length);
			const a = ticks.get(len) ?? [];
			a.push(i);
			ticks.set(len, a);
			runs.push([i, len]);
			i += len - 1;
		}
		let past = 0;
		for (const [p, len] of runs) {
			if (p < past) continue;
			const list = ticks.get(len) as number[];
			const q = list[lowerBound(list, p + len)];
			if (q === undefined) continue;
			past = q + len;
			this.code.set(p, past);
		}
		const stack: number[] = [];
		for (let i = 0; i < s.length; i++) {
			const span = this.code.get(i);
			if (span !== undefined) {
				i = span - 1;
				continue;
			}
			if (this.esc[i] || s[i] === "\\") continue;
			const ch = s[i];
			if (ch === "[") stack.push(i);
			else if (ch === "]" && stack.length)
				this.bracket.set(stack.pop() as number, i);
			else if (ch === "*" || ch === "_" || ch === "~") {
				const len = this.run(i, s.length);
				if (this.canClose(i, i + len)) {
					const a = this.closers.get(ch) ?? [];
					a.push(i);
					this.closers.set(ch, a);
				}
				i += len - 1;
			}
		}
	}

	/** Length of the run of s[i] starting at i, not past `end`. */
	run(i: number, end: number): number {
		let j = i + 1;
		while (j < end && this.s[j] === this.s[i] && !this.esc[j]) j++;
		return j - i;
	}

	canClose(i: number, j: number): boolean {
		const before = this.s[i - 1];
		if (before === undefined || SPACE.test(before)) return false;
		if (this.s[i] === "_" && j < this.s.length && WORD.test(this.s[j]))
			return false;
		return true;
	}

	canOpen(i: number, j: number): boolean {
		const after = this.s[j];
		if (after === undefined || SPACE.test(after)) return false;
		if (this.s[i] === "_" && i > 0 && WORD.test(this.s[i - 1])) return false;
		return true;
	}

	/** A sticky match of `re` at i that ends by `end`. */
	at(re: RegExp, i: number, end: number): RegExpExecArray | undefined {
		re.lastIndex = i;
		const m = re.exec(this.s);
		return m && i + m[0].length <= end ? m : undefined;
	}

	parse(from: number, end: number, inLink: boolean, depth = 0): Inline[] {
		const s = this.s;
		const out: Inline[] = [];
		let text = "";
		const flush = () => {
			if (text) out.push({ t: "text", v: text });
			text = "";
		};
		let i = from;
		while (i < end) {
			const ch = s[i];
			if (ch === "\\" && i + 1 < end && this.esc[i + 1]) {
				text += s[i + 1];
				i += 2;
				continue;
			}
			if (ch === "\n") {
				flush();
				out.push({ t: "br" });
				i++;
				continue;
			}
			if (this.esc[i]) {
				text += ch;
				i++;
				continue;
			}
			if (ch === "`") {
				const close = this.code.get(i);
				const len = this.run(i, end);
				if (close !== undefined && close <= end) {
					let v = s.slice(i + len, close - len).replace(/\n/g, " ");
					if (v.length > 2 && v[0] === " " && v.endsWith(" ") && v.trim())
						v = v.slice(1, -1);
					flush();
					out.push({ t: "code", v });
					i = close;
				} else {
					text += s.slice(i, i + len);
					i += len;
				}
				continue;
			}
			if (ch === "*" || ch === "_" || ch === "~") {
				const run = this.run(i, end);
				const got =
					depth < MAX_INLINE_DEPTH
						? this.emphasis(i, run, end, inLink, depth)
						: undefined;
				if (got) {
					flush();
					out.push(got.node);
					i = got.next;
				} else {
					text += s.slice(i, i + run);
					i += run;
				}
				continue;
			}
			if (!inLink && (ch === "[" || (ch === "!" && s[i + 1] === "["))) {
				const got = this.link(i, ch === "!" ? i + 1 : i, end, depth);
				if (got) {
					flush();
					out.push(...got.nodes);
					i = got.next;
					continue;
				}
			}
			if (!inLink && ch === "<") {
				const m = this.at(/<([^\s<>]{1,2048})>/y, i, end);
				const href = m ? safeHref(m[1]) : undefined;
				if (m && href) {
					flush();
					out.push({ t: "link", href, c: [{ t: "text", v: m[1] }] });
					i += m[0].length;
					continue;
				}
			}
			if (
				!inLink &&
				(ch === "h" || ch === "H") &&
				(i === 0 || !/[A-Za-z0-9/:.=&?#%+-]/.test(s[i - 1]))
			) {
				const m = this.at(
					/https?:\/\/[^\s<\u2e80-\u9fff\uff00-\uffef]{1,2048}/iy,
					i,
					end,
				);
				if (m) {
					let url = m[0].replace(/[.,:;!?'"*_~]+$/, "");
					const count = (c: string) => url.split(c).length - 1;
					while (url.endsWith(")") && count(")") > count("("))
						url = url.slice(0, -1);
					const href = safeHref(url);
					if (href) {
						flush();
						out.push({ t: "link", href, c: [{ t: "text", v: url }] });
						i += url.length;
						continue;
					}
				}
			}
			text += ch;
			i++;
		}
		flush();
		return out;
	}

	emphasis(
		i: number,
		run: number,
		end: number,
		inLink: boolean,
		depth: number,
	): { node: Inline; next: number } | undefined {
		const ch = this.s[i];
		if (ch === "~" ? run !== 2 : run > 3) return undefined;
		if (!this.canOpen(i, i + run)) return undefined;
		const list = this.closers.get(ch) ?? [];
		const first = lowerBound(list, i + run + 1);
		const last = Math.min(list.length, first + MAX_CLOSER_TRIES);
		for (let k = first; k < last; k++) {
			const q = list[k];
			if (q >= end) break;
			const qlen = this.run(q, end);
			if (qlen < run || (ch === "~" && qlen !== 2)) continue;
			// Use the closing run's last `run` characters.
			const contentEnd = q + qlen - run;
			const inner = this.parse(i + run, contentEnd, inLink, depth + 1);
			const node: Inline =
				ch === "~"
					? { t: "del", c: inner }
					: run === 1
						? { t: "em", c: inner }
						: run === 2
							? { t: "strong", c: inner }
							: { t: "strong", c: [{ t: "em", c: inner }] };
			return { node, next: q + qlen };
		}
		return undefined;
	}

	/** `[label](dest "title")` at `open`; `from` is the `!` of an image. */
	link(
		from: number,
		open: number,
		end: number,
		depth: number,
	): { next: number; nodes: Inline[] } | undefined {
		const s = this.s;
		const close = this.bracket.get(open);
		if (close === undefined || close >= end || s[close + 1] !== "(")
			return undefined;
		let j = close + 2;
		while (j < end && (s[j] === " " || s[j] === "\t")) j++;
		let dest: string;
		if (s[j] === "<") {
			const m = this.at(/<([^<>\n]{0,2048})>/y, j, end);
			if (!m) return undefined;
			dest = m[1];
			j += m[0].length;
		} else {
			let parens = 0;
			const start = j;
			const stop = Math.min(end, j + 2048);
			while (j < stop && !/\s/.test(s[j])) {
				if (s[j] === "\\" && j + 1 < end) {
					j += 2;
					continue;
				}
				if (s[j] === "(") parens++;
				else if (s[j] === ")") {
					if (parens === 0) break;
					parens--;
				}
				j++;
			}
			dest = s.slice(start, j).replace(/\\([!-/:-@[-`{-~])/g, "$1");
		}
		while (j < end && (s[j] === " " || s[j] === "\t")) j++;
		if (s[j] === '"' || s[j] === "'") {
			const m = this.at(
				s[j] === '"' ? /"[^"]{0,1024}"/y : /'[^']{0,1024}'/y,
				j,
				end,
			);
			if (!m) return undefined;
			j += m[0].length;
			while (j < end && (s[j] === " " || s[j] === "\t")) j++;
		}
		if (s[j] !== ")") return undefined;
		const next = j + 1;
		const label = this.parse(open + 1, close, true, depth + 1);
		const href = safeHref(dest);
		if (from !== open) {
			// An image: never an <img>; a link to it, or its source as text.
			const alt = plainText(label);
			const nodes: Inline[] = href
				? [
						{
							t: "link",
							href,
							image: true,
							c: [{ t: "text", v: `Image: ${alt || dest}` }],
						},
					]
				: [{ t: "text", v: s.slice(from, next) }];
			return { next, nodes };
		}
		// Not a safe target: the label alone, as text (no link).
		return { next, nodes: href ? [{ t: "link", href, c: label }] : label };
	}
}

export function plainText(c: Inline[]): string {
	return c
		.map((n) =>
			n.t === "text" || n.t === "code"
				? n.v
				: n.t === "br"
					? " "
					: plainText(n.c),
		)
		.join("");
}

export function parseInline(text: string): Inline[] {
	return new InlineParser(text).parse(0, text.length, false);
}

// ---- DOM ----

const HEAD_TAGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

function inlineDom(c: Inline[]): (Node | string)[] {
	return c.map((n): Node | string => {
		switch (n.t) {
			case "text":
				return n.v;
			case "code":
				return el("code", {}, n.v);
			case "br":
				return el("br");
			case "em":
				return el("em", {}, ...inlineDom(n.c));
			case "strong":
				return el("strong", {}, ...inlineDom(n.c));
			case "del":
				return el("del", {}, ...inlineDom(n.c));
			default: // link
				return el(
					n.image ? "a.md-img" : "a",
					{ href: n.href, target: "_blank", rel: "noopener noreferrer" },
					...inlineDom(n.c),
				);
		}
	});
}

function blockDom(b: Block): HTMLElement {
	switch (b.t) {
		case "p":
			return el("p", {}, ...inlineDom(b.c));
		case "h":
			return el(
				HEAD_TAGS[Math.min(Math.max(b.level, 1), 6) - 1],
				{},
				...inlineDom(b.c),
			);
		case "code":
			return el(
				"pre.md-code",
				b.lang ? { "data-lang": b.lang } : {},
				el("code", {}, b.v),
			);
		case "quote":
			return el("blockquote", {}, ...b.c.map(blockDom));
		case "hr":
			return el("hr");
		case "list": {
			const items = b.items.map((it) => {
				if (!it.task) return el("li", {}, ...it.c.map(blockDom));
				const box = el("input", {
					type: "checkbox",
					disabled: true,
					checked: it.task === "done",
				});
				const [head, ...rest] = it.c;
				const first =
					head?.t === "p"
						? el("p", {}, box, " ", ...inlineDom(head.c))
						: el("p", {}, box);
				const others = (head?.t === "p" ? rest : it.c).map(blockDom);
				return el("li.task", {}, first, ...others);
			});
			return b.ordered
				? el("ol", b.start ? { start: String(b.start) } : {}, ...items)
				: el("ul", {}, ...items);
		}
		case "table": {
			const cell = (tag: "th" | "td", c: Inline[], k: number) => {
				const a = b.align[k];
				return el(a ? `${tag}.al-${a}` : tag, {}, ...inlineDom(c));
			};
			return el(
				"div.md-table",
				{},
				el(
					"table",
					{},
					el(
						"thead",
						{},
						el("tr", {}, ...b.head.map((c, k) => cell("th", c, k))),
					),
					el(
						"tbody",
						{},
						...b.rows.map((r) =>
							el("tr", {}, ...r.map((c, k) => cell("td", c, k))),
						),
					),
				),
			);
		}
	}
}

export const blockNodes = (blocks: Block[]): HTMLElement[] =>
	blocks.map(blockDom);

/**
 * The assistant text as DOM nodes. If the parser ever throws, the text is
 * shown as typed instead: a message never goes missing.
 */
export function renderMarkdown(text: string): HTMLElement[] {
	return renderBlocks(text).nodes;
}

/** As `renderMarkdown`, with the block each node shows; none for a text shown as typed. */
export function renderBlocks(text: string): {
	blocks: Block[];
	nodes: HTMLElement[];
} {
	try {
		const blocks = parseMarkdown(text);
		return { blocks, nodes: blockNodes(blocks) };
	} catch {
		return { blocks: [], nodes: [el("p.md-raw", {}, text)] };
	}
}

/** `text` with its inline formats only: a list or heading marker stays as typed. */
export function renderInline(text: string): (Node | string)[] {
	return inlineDom(parseInline(text));
}
