/**
 * FOX-87: no hand-written padStart(2, "0") time format in hub/web/src and
 * shared/src outside shared/src/time-text.ts.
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

test('no padStart(2, "0") time format outside shared/src/time-text.ts [FOX-87 AC5]', () => {
	assert.equal(hits(/padStart\(2, "0"\)/, (f) => f === MODULE).join("\n"), "");
});
