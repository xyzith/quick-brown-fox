/**
 * The rule that e2e files import the helpers of runner/test/fixtures/ and
 * never define their own of the same name (FOX-67). Checked by
 * e2e-test-files.test.ts and, so that a ticket sees a clash before the daily
 * full test does, by the unit test own-helpers.test.ts (FOX-258).
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** The e2e-main modules, as paths from the repo root. */
const mainModules = () =>
	readdirSync(join(ROOT, "runner/test/e2e-main"))
		.filter((f) => f.endsWith(".ts"))
		.sort()
		.map((f) => `runner/test/e2e-main/${f}`);

/** Fails with 「file: name」 for each function fixtures/ exports that an e2e file or e2e-main module defines too. */
export async function assertNoOwnHelpers() {
	const fixtures = readdirSync(join(ROOT, "runner/test/fixtures")).filter(
		(f) => /\.(ts|mts)$/.test(f) && !f.endsWith(".d.mts"),
	);
	// Only functions (FOX-79): a value or a type of the same name is not a helper.
	const provided = new Set<string>();
	for (const f of fixtures)
		for (const [name, v] of Object.entries(
			await import(new URL(f, import.meta.url).href),
		))
			if (typeof v === "function") provided.add(name);
	for (const h of ["git", "gitRepo", "waitFor", "sleep", "jwt", "run"])
		assert.ok(provided.has(h), `fixtures/ provides ${h}`);
	const files = [
		...readdirSync(join(ROOT, "runner/test"))
			.filter((f) => /^e2e[^/]*\.test\.ts$/.test(f))
			.map((f) => `runner/test/${f}`),
		...mainModules(),
	];
	const own: string[] = [];
	for (const f of files) {
		// Top level, and a module's register() body (one tab in).
		const depth = f.includes("/e2e-main/") ? "\\t?" : "";
		const def = new RegExp(
			`^${depth}(?:export )?(?:async )?(?:function\\*? |const |let |var )(\\w+)\\b`,
			"gm",
		);
		for (const m of readFileSync(join(ROOT, f), "utf8").matchAll(def))
			if (provided.has(m[1])) own.push(`${f}: ${m[1]}`);
	}
	assert.deepEqual(own, []);
}
