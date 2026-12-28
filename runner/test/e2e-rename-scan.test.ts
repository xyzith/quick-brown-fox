/**
 * FOX-172, what is left of the old names in the repo: every file git tracks or
 * would track, its name and its lines. The old names are written in pieces
 * here (and in fixtures/rename.ts), so this file needs no exemption; a test
 * that has to feed one in does the same.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { OLD_NAME, OLD_REF, OLD_REMOTE } from "./fixtures/rename.ts";
import { assertNoHits, scanRepo } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

const PREFIX = OLD_REF.slice(0, -1); // upper case, no dash
const lower = PREFIX.toLowerCase();
const LEFTOVERS: [what: string, re: RegExp][] = [
	["the old project name", new RegExp(OLD_NAME, "i")],
	["the old prefix in a reference", new RegExp(`\\b${OLD_REF}[A-Z$<]`)],
	[
		"the old remote, element, event or class prefix",
		new RegExp(`(?<![A-Za-z0-9])${lower}-[a-z]`),
	],
	[
		"a ticket number with the old prefix in a name",
		new RegExp(`(?<![A-Za-z0-9])${lower}\\d{2,}`),
	],
	["an old environment variable", new RegExp(`\\b${PREFIX}_[A-Z]`)],
	[
		"an old identifier",
		new RegExp(`(?<![A-Za-z0-9])(${lower}|${PREFIX[0]}${lower[1]})[A-Z][a-z]`),
	],
];

/**
 * A host name that holds the project's new name. The hub's address keeps its
 * own name and must not be tied to the new one (it is out of the ticket's
 * scope, and personal data by AGENTS.md), so no file may have one.
 */
const HOST =
	/\b[a-z0-9.-]*(fox|quick-?brown)[a-z0-9-]*\.(dev|com|net|org|app|io)\b/i;

const scan = (re: RegExp) => scanRepo(ROOT, (line) => re.test(line));

test("no test tag and no ticket reference with the old prefix is left in the repo [FOX-172 AC7]", () => {
	assertNoHits("old tags", scan(new RegExp(`\\[${OLD_REF}\\d+ AC`)));
	assertNoHits("old references", scan(new RegExp(`\\b${OLD_REF}\\d`, "i")));
	assert.ok(
		scan(/\[FOX-\d+ AC\d+\]/).length > 100,
		"the tests carry the new tags",
	);
});

test("the deploy script and the docs name the remote fox-sync, never the old one [FOX-172 AC8]", () => {
	assertNoHits("the old remote", scan(new RegExp(OLD_REMOTE, "i")));
	for (const file of [
		"AGENTS.md",
		"deploy/deploy.sh",
		".claude/skills/deploy/SKILL.md",
		".claude/rules/tickets.md",
		".claude/rules/tests.md",
	])
		assert.match(readFileSync(join(ROOT, file), "utf8"), /\bfox-sync\b/, file);
});

test("no old name is left; the new ones are in place; no host name holds the new name [FOX-172 AC9]", () => {
	assertNoHits(
		"old names",
		LEFTOVERS.flatMap(([what, re]) => scan(re).map((at) => `${at}  (${what})`)),
	);
	for (const file of [
		".fox/test-unit",
		".fox/test-e2e",
		".fox/worktree-setup",
		".fox/accept-check",
		"runner/bin/fox-runner",
		"runner/deploy/fox-runner.service",
		"deploy/fox.service",
		"deploy/fox-backup.service",
		"deploy/fox-backup.timer",
	])
		assert.ok(existsSync(join(ROOT, file)), file);
	for (const dir of ["hub", "runner", "shared"])
		assert.equal(
			JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8")).name,
			`@fox/${dir}`,
		);
	assertNoHits("a host name with the new name", scan(HOST));
});
