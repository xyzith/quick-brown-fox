/**
 * FOX-116: what the claude CLI offers for loading the runner's own phase
 * documents (a plugin through --plugin-dir, its skills) is written down in
 * the repo's notes on the claude CLI. The choice and its reason are the
 * ticket's decision (recorded by the session through the CLI, not here).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const REF = join(import.meta.dirname, "../../.claude/refs/claude-cli.md");

test(".claude/refs/claude-cli.md records how claude loads a runner-made plugin's skills (--plugin-dir) [FOX-116 AC5]", () => {
	const text = readFileSync(REF, "utf8");
	const at = text.indexOf("FOX-116");
	assert.ok(at >= 0, "an entry for FOX-116");
	// The entry: from its first mention to the next heading.
	const rest = text.slice(at);
	const end = rest.slice(1).search(/\n#/);
	const part = end < 0 ? rest : rest.slice(0, end + 1);
	assert.match(part, /--plugin-dir/, "it names --plugin-dir");
	assert.match(part, /skill/i, "and how the plugin's skills load");
});
