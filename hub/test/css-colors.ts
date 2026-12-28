/**
 * FOX-28 / FOX-57: no color literal outside :root, in every css file under
 * hub/web/assets (app.css and each shadow element's own sheet). Pure over
 * a directory, so tests can point it at a temp copy with a stray literal.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export const ASSETS = new URL("../web/assets/", import.meta.url);

/** Each `name(…)` call in `s`, parentheses balanced. */
export function calls(s: string, name: string): string[] {
	const out: string[] = [];
	const re = new RegExp(`\\b${name}\\(`, "gi");
	for (let m = re.exec(s); m; m = re.exec(s)) {
		let depth = 0;
		let i = m.index + m[0].length - 1;
		for (; i < s.length; i++) {
			if (s[i] === "(") depth++;
			else if (s[i] === ")" && --depth === 0) break;
		}
		out.push(s.slice(m.index, i + 1));
	}
	return out;
}

/** Innermost blocks `selector { declarations }`, comments dropped. */
export function cssBlocks(css: string): { selector: string; body: string }[] {
	return [
		...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]*)\{([^{}]*)\}/g),
	].map((m) => ({ selector: m[1].trim(), body: m[2] }));
}

/** The color literals in a block's declarations (oklch() is checked apart). */
export function colorLiterals(body: string): string[] {
	return [
		...(body.match(/#[0-9a-f]{3,8}\b/gi) ?? []),
		...calls(body, "rgba?"),
		...calls(body, "hsla?"),
		...calls(body, "hwb"),
		...calls(body, "lab"),
		...calls(body, "lch"),
		...calls(body, "oklab"),
		...(body.match(/:\s*[^;]*\b(white|black|gray|grey|red|blue|green)\b/gi) ??
			[]),
	];
}

/** Every .css file under `dir`, relative paths, sorted. */
export async function cssFiles(dir: string | URL): Promise<string[]> {
	return (await readdir(dir, { recursive: true }))
		.filter((f) => f.endsWith(".css"))
		.sort();
}

/** `file: selector: literal` for each color literal outside :root in any css under `dir`. */
export async function colorProblems(dir: string | URL): Promise<string[]> {
	const root = dir instanceof URL ? dir.pathname : dir;
	const bad: string[] = [];
	for (const f of await cssFiles(root))
		for (const b of cssBlocks(await readFile(join(root, f), "utf8"))) {
			if (b.selector === ":root") continue;
			for (const l of colorLiterals(b.body))
				bad.push(`${f}: ${b.selector}: ${l}`);
			for (const o of calls(b.body, "oklch"))
				if (!/var\(--/.test(o)) bad.push(`${f}: ${b.selector}: ${o}`);
		}
	return bad;
}
