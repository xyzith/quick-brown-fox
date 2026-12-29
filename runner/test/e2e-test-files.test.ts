/**
 * FOX-67: the e2e layout that keeps tickets from colliding. .fox/test-e2e
 * finds its files itself, and every tag names its ticket: [FOX-N ACn].
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { repoFiles } from "./fixtures/util.ts";

const exec = promisify(execFile);
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

/** Test (and describe) names in a source file, as written. */
const NAME = /\b(test|btest|it|describe)\(\s*(["'`])((?:\\.|(?!\2)[^\\])*)\2/g;
function namesIn(source: string, kinds = ["test", "btest", "it"]) {
	return [...source.matchAll(NAME)]
		.filter((m) => kinds.includes(m[1]))
		.map((m) => m[3]);
}
const listed = async () =>
	(await exec("bash", [".fox/test-e2e", "--list"], { cwd: ROOT })).stdout
		.trim()
		.split("\n");
const trackedTests = () =>
	repoFiles(ROOT).filter((f) =>
		/^(runner|hub|shared)\/test\/.*\.(ts|mts|mjs)$/.test(f),
	);

test("test-e2e finds every runner/test/e2e*.test.ts and hub/test/*.e2e.ts once and nothing else, no unit test, module or fixture [FOX-67 AC1]", async () => {
	const found = await listed();
	assert.equal(new Set(found).size, found.length, "no file twice");
	assert.deepEqual(
		found.sort(),
		repoFiles(ROOT)
			.filter((f) =>
				/^(runner\/test\/e2e[^/]*\.test\.ts|hub\/test\/[^/]+\.e2e\.ts)$/.test(
					f,
				),
			)
			.sort(),
	);
});

test("every test name in the repo's test files tags criteria only as [FOX-N ACn]: no bare [ACn], (#N ACn) or (FOX-N ACn) [FOX-67 AC7]", () => {
	const bad: string[] = [];
	for (const f of trackedTests())
		for (const n of namesIn(read(f), ["test", "btest", "it", "describe"])) {
			const rest = n.replace(/\[FOX-\d+ AC\d+\]/g, "");
			if (
				/\[[^\]]*\bAC\d+\b[^\]]*\]/.test(rest) ||
				/\([^()]*\bAC\d+\b[^()]*\)/.test(rest)
			)
				bad.push(`${f}: ${n}`);
		}
	assert.deepEqual(bad, []);
	// The tags are there to be counted: a good share of the tests carry one.
	const tagged = trackedTests().flatMap((f) =>
		namesIn(read(f)).filter((n) => /\[FOX-\d+ AC\d+\]/.test(n)),
	);
	assert.ok(tagged.length > 300, `${tagged.length} tagged tests`);
});
