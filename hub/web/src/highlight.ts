/**
 * A small line-by-line syntax colourer for diffs (FOX-11; no package:
 * the front end has no runtime dependencies). Only comments, strings,
 * keywords and numbers, for the extensions in LANGS; anything else, and
 * over-long lines, stay plain text. A string or comment spanning lines is
 * coloured on its first line only, and a JS regex literal is not
 * recognised (a quote in one colours the rest of the line); accepted. Output is spans and text
 * nodes, never HTML.
 */
import { el } from "./dom.ts";

interface Lang {
	/** Line comment starts: "//", "#", "--". */
	line: string[];
	/** Has /* … *\/ comments. */
	block: boolean;
	/** String quotes; a backslash escapes inside them. */
	quotes: string;
	/** Quotes with no escapes inside (sh's '…'). */
	raw?: string;
	keywords: Set<string>;
	/** Keywords match in any case (SQL). */
	caseless?: boolean;
}

const words = (s: string) => new Set(s.split(" "));
const JS = words(
	"as async await break case catch class const continue debugger default delete do else enum export extends false finally for from function if implements import in instanceof interface let new null of private protected public readonly return satisfies static super switch this throw true try type typeof undefined var void while with yield",
);
const c = (keywords: Set<string>, quotes = `"'`): Lang => ({
	line: ["//"],
	block: true,
	quotes,
	keywords,
});
const hash = (keywords: Set<string>): Lang => ({
	line: ["#"],
	block: false,
	quotes: `"'`,
	keywords,
});

const JS_LANG = c(JS, "\"'`");
const LANGS: Record<string, Lang> = {
	json: {
		line: [],
		block: false,
		quotes: `"`,
		keywords: words("true false null"),
	},
	css: { line: [], block: true, quotes: `"'`, keywords: words("important") },
	rs: c(
		words(
			"as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while",
		),
		`"`,
	),
	py: hash(
		words(
			"and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield",
		),
	),
	sh: {
		...hash(
			words(
				"case do done elif else esac export fi for function if in local readonly return set then until while",
			),
		),
		quotes: `"`,
		raw: "'",
	},
	sql: {
		caseless: true,
		line: ["--"],
		block: true,
		quotes: `'"`,
		keywords: words(
			"and as by create delete drop from group having index insert into join key left not null on or order primary select set table update values where",
		),
	},
};
LANGS.bash = LANGS.sh;
for (const ext of "ts tsx mts cts js jsx mjs cjs".split(" "))
	LANGS[ext] = JS_LANG;

/** Lines longer than this are not coloured. */
const MAX_CHARS = 2000;

/** The language for a file path, by extension; undefined = plain text. */
export function langOf(path: string): Lang | undefined {
	const base = path.split("/").pop() ?? "";
	const dot = base.lastIndexOf(".");
	if (dot < 0) return undefined;
	const ext = base.slice(dot + 1).toLowerCase();
	return Object.hasOwn(LANGS, ext) ? LANGS[ext] : undefined;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const patterns = new Map<Lang, RegExp>();
/** One alternation: comment | string | number | word. */
function pattern(lang: Lang): RegExp {
	let re = patterns.get(lang);
	if (re) return re;
	const alts: string[] = [];
	// "#" starts a comment only after a blank or at the start (not ${#a} or $#).
	const com = lang.line.map((l) => `${l === "#" ? "(?<!\\S)" : ""}${esc(l)}.*`);
	if (lang.block) com.push(String.raw`\/\*.*?(?:\*\/|$)`);
	// Every kind keeps its group (1 comment, 2 string) even when the language
	// has none: an empty one is a group that never matches.
	alts.push(`(${com.join("|") || "(?!)"})`);
	const q = [
		...[...lang.quotes].map(
			(ch) => `${esc(ch)}(?:[^${esc(ch)}\\\\]|\\\\.)*(?:${esc(ch)}|$)`,
		),
		...[...(lang.raw ?? "")].map(
			(ch) => `${esc(ch)}[^${esc(ch)}]*(?:${esc(ch)}|$)`,
		),
	];
	alts.push(`(${q.join("|") || "(?!)"})`);
	alts.push(
		String.raw`(\b(?:0[xX][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)\b)`,
	);
	alts.push(String.raw`([A-Za-z_$][\w$]*)`);
	re = new RegExp(alts.join("|"), "g");
	patterns.set(lang, re);
	return re;
}

/** One line as text nodes and coloured spans (`tok-com/str/num/kw`). */
export function highlightLine(lang: Lang | undefined, text: string): Node[] {
	if (!lang || text.length > MAX_CHARS) return [document.createTextNode(text)];
	const re = pattern(lang);
	re.lastIndex = 0;
	const out: Node[] = [];
	let plain = "";
	let at = 0;
	const flush = () => {
		if (plain) out.push(document.createTextNode(plain));
		plain = "";
	};
	const span = (cls: string, s: string) => {
		flush();
		out.push(el(`span.${cls}`, {}, s));
	};
	for (let m = re.exec(text); m; m = re.exec(text)) {
		plain += text.slice(at, m.index);
		at = m.index + m[0].length;
		if (m[1] !== undefined) span("tok-com", m[0]);
		else if (m[2] !== undefined) span("tok-str", m[0]);
		else if (m[3] !== undefined) span("tok-num", m[0]);
		else if (lang.keywords.has(lang.caseless ? m[0].toLowerCase() : m[0]))
			span("tok-kw", m[0]);
		else plain += m[0];
	}
	plain += text.slice(at);
	flush();
	return out;
}
