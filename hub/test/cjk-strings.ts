/**
 * FOX-88: finds CJK text (Han, Hiragana, Katakana, Hangul) in the string
 * literals and template literals of TypeScript source, comments left out.
 * A small tokenizer of its own (no compiler API): it knows comments, the
 * three kinds of quotes, `${…}` inside templates (nested to any depth) and
 * regex literals, so a quote in a regex or a comment does not start a string.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/** Han, Hiragana, Katakana or Hangul. */
export const CJK =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export interface Literal {
	/** 1-based line where it starts. */
	line: number;
	/** Its text as written (a template's text parts only, without `${…}`). */
	text: string;
}

/** Words after which a `/` starts a regex, not a division. */
const REGEX_AFTER_WORD = new Set([
	"return",
	"typeof",
	"case",
	"do",
	"else",
	"in",
	"of",
	"new",
	"delete",
	"void",
	"throw",
	"yield",
	"await",
	"instanceof",
]);

/** Every string and template literal in `src`, comments skipped. */
export function literals(src: string): Literal[] {
	const out: Literal[] = [];
	let i = 0;
	const lineAt = (k: number) => src.slice(0, k).split("\n").length;
	/** The last significant token's end: a char, or a word. */
	let prev = "";

	const quoted = (q: string) => {
		const start = i;
		i++;
		let text = "";
		while (i < src.length && src[i] !== q) {
			if (src[i] === "\\") {
				text += src.slice(i, i + 2);
				i += 2;
				continue;
			}
			if (src[i] === "\n") break;
			text += src[i++];
		}
		i++;
		out.push({ line: lineAt(start), text });
		prev = '"';
	};

	const regex = () => {
		i++;
		let inClass = false;
		while (i < src.length) {
			const c = src[i];
			if (c === "\\") {
				i += 2;
				continue;
			}
			if (c === "\n") break;
			if (c === "[") inClass = true;
			else if (c === "]") inClass = false;
			else if (c === "/" && !inClass) {
				i++;
				break;
			}
			i++;
		}
		while (i < src.length && /[a-z]/i.test(src[i])) i++;
		prev = "/re";
	};

	const template = () => {
		const start = i;
		i++;
		let text = "";
		while (i < src.length && src[i] !== "`") {
			if (src[i] === "\\") {
				text += src.slice(i, i + 2);
				i += 2;
				continue;
			}
			if (src[i] === "$" && src[i + 1] === "{") {
				i += 2;
				code(true);
				text += "\u0000";
				continue;
			}
			text += src[i++];
		}
		i++;
		out.push({ line: lineAt(start), text });
		prev = '"';
	};

	/** Code up to the end, or (inside `${`) up to its closing `}`. */
	const code = (inTemplate: boolean) => {
		let depth = 0;
		while (i < src.length) {
			const c = src[i];
			const n = src[i + 1];
			if (c === "/" && n === "/") {
				const e = src.indexOf("\n", i);
				i = e < 0 ? src.length : e;
				continue;
			}
			if (c === "/" && n === "*") {
				const e = src.indexOf("*/", i + 2);
				i = e < 0 ? src.length : e + 2;
				continue;
			}
			if (c === "'" || c === '"') {
				quoted(c);
				continue;
			}
			if (c === "`") {
				template();
				continue;
			}
			if (c === "/") {
				const regexHere =
					prev === "" ||
					/^[(,=:[!&|?{};+\-*%<>~^]$/.test(prev) ||
					REGEX_AFTER_WORD.has(prev);
				if (regexHere) {
					regex();
					continue;
				}
				i++;
				prev = "/";
				continue;
			}
			if (/\s/.test(c)) {
				i++;
				continue;
			}
			if (/[\p{L}\p{N}_$]/u.test(c)) {
				const s = i;
				while (i < src.length && /[\p{L}\p{N}_$]/u.test(src[i])) i++;
				prev = src.slice(s, i);
				continue;
			}
			if (c === "{") depth++;
			if (c === "}") {
				if (inTemplate && depth === 0) {
					i++;
					return;
				}
				depth--;
			}
			prev = c;
			i++;
		}
	};

	code(false);
	return out;
}

/** The literals in `src` that contain CJK text. */
export const cjkLiterals = (src: string) =>
	literals(src).filter((l) => CJK.test(l.text));

/** `file:line: text` for every CJK literal in `dir`'s *.ts files. */
export async function cjkInDir(dir: string): Promise<string[]> {
	const found: string[] = [];
	for (const f of (await readdir(dir)).filter((f) => f.endsWith(".ts")).sort())
		for (const l of cjkLiterals(await readFile(join(dir, f), "utf8")))
			found.push(`${f}:${l.line}: ${l.text.slice(0, 80)}`);
	return found;
}
