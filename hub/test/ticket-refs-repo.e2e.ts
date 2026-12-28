/**
 * FOX-62 AC8: no tracked file (docs, .claude/rules, code and comments) writes
 * a ticket as "ticket #<digits>" or "工單 #<digits>"; they say FOX-<digits>.
 * The only lines let through are tests' old-format squash subjects
 * ("Ticket #<digits>: …"), kept on purpose to prove old commits still count.
 * Not a *.test.ts: only .fox/test-e2e runs it.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Built in pieces so this file does not match itself. */
const HASH = "#";
const OLD_REF = new RegExp(`(ticket|工單) ?${HASH}[0-9]`, "i");
/** An old-format squash subject, as tests write it to simulate old commits. */
const OLD_SUBJECT = new RegExp(`Ticket ${HASH}[0-9]+: `);
const isTest = (file: string) => /(^|\/)test\//.test(file);

test("no tracked file says 「ticket #N」 or 「工單 #N」 outside tests' old-format squash subjects [FOX-62 AC8]", () => {
	const files = execFileSync("git", ["ls-files", "-z"], {
		cwd: ROOT,
		encoding: "utf8",
	})
		.split("\0")
		.filter(Boolean);
	const hits: string[] = [];
	for (const file of files) {
		let text: string;
		try {
			text = readFileSync(join(ROOT, file), "utf8");
		} catch {
			continue; // a tracked symlink to a directory, or gone
		}
		if (text.includes("\0")) continue; // binary
		text.split("\n").forEach((line, i) => {
			if (!OLD_REF.test(line)) return;
			if (isTest(file) && OLD_SUBJECT.test(line)) return;
			hits.push(`${file}:${i + 1}: ${line.trim().slice(0, 160)}`);
		});
	}
	assert.equal(hits.join("\n"), "");
});
