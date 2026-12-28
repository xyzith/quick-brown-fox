/**
 * FOX-112: a ticket session's `ticket test` drops the output tail when all
 * pass, but the daily full test of main (FOX-70) keeps it in its record,
 * which the 每日測試 tab shows.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DAILY_TAIL, type DailyPart } from "@fox/shared";
import { runDaily } from "../src/daily.ts";
import { gitRepo } from "./fixtures/util.ts";

const dirs: string[] = [];
after(async () => {
	for (const d of dirs) await rm(d, { recursive: true, force: true });
});

/** A passing TAP run that prints `label` lines of noise first. */
const passingScript = (label: string) => `#!/usr/bin/env bash
for i in $(seq 1 120); do echo "# ${label} noise line $i"; done
echo "TAP version 13"
echo "ok 1 - ${label} adds up"
echo "ok 2 - ${label} parses"
echo "1..2"
echo "# tests 2"
echo "# pass 2"
echo "# fail 0"
echo "${label} output end"
`;

test("a daily run of main where unit and e2e all pass keeps each suite's output tail in its record [FOX-112 AC4]", async () => {
	const dir = await mkdtemp(join(tmpdir(), "fox-daily-tail-"));
	dirs.push(dir);
	const seed = gitRepo(join(dir, "seed"), {
		".fox/test-unit": passingScript("unit"),
		".fox/test-e2e": passingScript("e2e"),
	});
	const up = join(dir, "up.git");
	execFileSync("git", ["clone", "-q", "--bare", seed, up]);
	const clone = join(dir, "clone");
	execFileSync("git", ["clone", "-q", "-o", "fox-sync", up, clone]);

	const r = await runDaily(clone, "repo", join(dir, "state"));
	assert.equal(r.ran, true, JSON.stringify(r));
	if (!r.ran) return;
	for (const kind of ["unit", "e2e"] as const) {
		const part: DailyPart = r.result[kind];
		assert.equal(part.ok, true, `${kind}: ${part.tail}`);
		assert.equal(part.pass, 2, kind);
		assert.equal(part.fail, 0, kind);
		assert.equal(typeof part.tail, "string", kind);
		assert.ok(part.tail.length > 0, `${kind}: tail kept`);
		assert.ok(part.tail.length <= DAILY_TAIL, kind);
		assert.match(part.tail, new RegExp(`${kind} output end\\n?$`), kind);
		assert.match(part.tail, new RegExp(`ok 2 - ${kind} parses`), kind);
	}
});
