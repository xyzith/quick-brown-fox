/**
 * A TAP `# SKIP` / `# TODO` directive at the end of an `ok` / `not ok` line
 * (any case). node:test prints a `#` inside a test's name as `\#`, so the
 * directive is a `#` after whitespace, never after a backslash.
 */
export const TAP_DIRECTIVE = /\s+# (?:TODO|SKIP)\b.*$/i;

/**
 * The `ok` / `not ok` lines among TAP lines from `from` on, without SKIP and
 * TODO ones: each with the line range of it and its YAML diagnostics.
 */
export function* tapResults(
	lines: string[],
	from = 0,
): Generator<{ ok: boolean; start: number; end: number }> {
	for (let i = from; i < lines.length; i++) {
		const t = /^\s*(not )?ok \d+\b/.exec(lines[i]);
		if (!t) continue;
		const start = i;
		if (/^\s*---\s*$/.test(lines[i + 1] ?? ""))
			for (i += 2; i < lines.length; i++)
				if (/^\s*\.\.\.\s*$/.test(lines[i])) break;
		if (!TAP_DIRECTIVE.test(lines[start])) yield { ok: !t[1], start, end: i };
	}
}

/** The `# pass` / `# fail` line that ends one script's TAP. */
const TAP_COUNT = /^#\s+(?:pass|fail)\s+\d+\s*$/;

/**
 * Passed and failed tests of a killed run that no `# pass` / `# fail`
 * summary counts (FOX-186): the `ok` / `not ok` lines after the last one.
 * Suites, SKIP and TODO are left out, as node:test's summary does.
 */
export function tapUnsummed(out: string): { pass: number; fail: number } {
	const lines = out.split("\n");
	const from = lines.findLastIndex((l) => TAP_COUNT.test(l)) + 1;
	const n = { pass: 0, fail: 0 };
	for (const { ok, start, end } of tapResults(lines, from))
		if (
			!lines.slice(start, end + 1).some((l) => /^\s*type: 'suite'\s*$/.test(l))
		)
			n[ok ? "pass" : "fail"]++;
	return n;
}
