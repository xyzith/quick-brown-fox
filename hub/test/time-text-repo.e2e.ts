/**
 * FOX-87 AC5: the old private time formatters in hub/web/src and shared/src
 * are gone (they call shared/src/time-text.ts now), no hand-written
 * padStart(2, "0") time format is left outside that module, and the
 * front-end helper list names the new helpers.
 * Not a *.test.ts: only .fox/test-e2e runs it.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DIRS = ["hub/web/src", "shared/src"];
const MODULE = "shared/src/time-text.ts";

/** The .ts files under DIRS, repo-relative, with their text. */
function sources(): [string, string][] {
	return DIRS.flatMap((dir) =>
		readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
			.filter((f) => f.endsWith(".ts"))
			.map((f): [string, string] => [
				`${dir}/${f}`,
				readFileSync(join(ROOT, dir, f), "utf8"),
			]),
	);
}

/** Lines of the sources matching `re`, as file:line: text. */
function hits(re: RegExp, skip: (file: string) => boolean = () => false) {
	const out: string[] = [];
	for (const [file, text] of sources()) {
		if (skip(file)) continue;
		text.split("\n").forEach((line, i) => {
			if (re.test(line)) out.push(`${file}:${i + 1}: ${line.trim()}`);
		});
	}
	return out;
}

test("the shared time module exists [FOX-87 AC5]", () => {
	assert.ok(
		sources().some(([f]) => f === MODULE),
		`${MODULE} exists`,
	);
});

test("no .ts in hub/web/src or shared/src defines elapsedText, fmtDuration, leftText, fmt or when [FOX-87 AC5]", () => {
	const def =
		/\b(function|const|let)\s+(elapsedText|fmtDuration|leftText)\b|function fmt\(|function when\(/;
	assert.equal(hits(def).join("\n"), "");
});

test("the 工單 list's standby text has no own minute helper (const min =) [FOX-87 AC5]", () => {
	const text = readFileSync(join(ROOT, "hub/web/src/ticket-list.ts"), "utf8");
	assert.doesNotMatch(text, /const min =/);
});

test('no padStart(2, "0") time format outside shared/src/time-text.ts [FOX-87 AC5]', () => {
	assert.equal(hits(/padStart\(2, "0"\)/, (f) => f === MODULE).join("\n"), "");
});

test(".claude/refs/web-utils.md lists durationText and dateTimeText [FOX-87 AC5]", () => {
	const doc = readFileSync(join(ROOT, ".claude/refs/web-utils.md"), "utf8");
	assert.match(doc, /durationText/);
	assert.match(doc, /dateTimeText/);
});
