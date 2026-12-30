/**
 * FOX-125: the runner's reconnect delay in production starts at 1000ms, and a
 * daily run's tail keeps the failures that come early in a long TAP output.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DAILY_TAIL, type DailyPart, parseDailyResult } from "@fox/shared";
import { WebSocketServer } from "ws";
import { runDaily } from "../src/daily.ts";
import { HubClient } from "../src/hub-client.ts";
import { emptyHomeSandbox } from "./fixtures/box.ts";
import { gitRepo, waitFor } from "./fixtures/util.ts";

const dirs: string[] = [];
after(async () => {
	for (const d of dirs) await rm(d, { recursive: true, force: true });
});

test("the production reconnect delay still starts at 1000ms [FOX-125 AC1]", async () => {
	const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	await new Promise((r) => wss.once("listening", r));
	const at: number[] = [];
	let closedAt = 0;
	wss.on("connection", (ws) => {
		at.push(Date.now());
		if (at.length === 1)
			setTimeout(() => {
				closedAt = Date.now();
				ws.close(1001, "bye");
			}, 50);
	});
	const c = new HubClient({
		url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
		headers: () => ({}),
		onOpen: () => {},
		onFrame: () => {},
	});
	try {
		c.start();
		await waitFor(() => at.length >= 2, "the second connect", 10_000);
		const gap = at[1] - closedAt;
		assert.ok(gap >= 950, `redialed ${gap}ms after the drop`);
		assert.ok(gap < 5000, `redialed ${gap}ms after the drop`);
	} finally {
		c.stop();
		wss.close();
	}
});

/** TAP like node:test's: two failures with YAML diagnostics early, then lots of passing output. */
const failingScript = (label: string) => `#!/usr/bin/env bash
cat <<'TAP'
TAP version 13
# Subtest: ${label} keepalive redials
not ok 1 - ${label} keepalive redials
  ---
  duration_ms: 1501.2
  location: '/srv/repo/runner/test/${label}-a.test.ts:51:2'
  failureType: 'testCodeFailure'
  error: '${label}-connects=1'
  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: true
  actual: false
  operator: '=='
  stack: |-
    TestContext.<anonymous> (/srv/repo/runner/test/${label}-a.test.ts:64:10)
  ...
# Subtest: ${label} list is newest first
not ok 2 - ${label} list is newest first
  ---
  duration_ms: 6012.9
  location: '/srv/repo/runner/test/${label}-b.test.ts:100:2'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly deep-equal:
    + actual - expected

      [
    +   '${label}-actual-other-id'
    -   '${label}-expected-other-id'
      ]
  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected:
    - '${label}-expected-other-id'
  actual:
    - '${label}-actual-other-id'
  operator: 'deepStrictEqual'
  ...
TAP
for i in $(seq 3 400); do
	echo "# Subtest: ${label} passing test number $i with a fairly long name"
	echo "ok $i - ${label} passing test number $i with a fairly long name"
	echo "  ---"
	echo "  duration_ms: 1.5"
	echo "  ..."
done
echo "1..400"
echo "# tests 400"
echo "# pass 398"
echo "# fail 2"
echo "${label} output end"
exit 1
`;

test("a daily run whose unit and e2e fail early in a long output keeps each failed test's name and error in its tail [FOX-125 AC3]", async () => {
	const dir = await mkdtemp(join(tmpdir(), "fox-daily-fail-tail-"));
	dirs.push(dir);
	const seed = gitRepo(join(dir, "seed"), {
		".fox/test-unit": failingScript("unit"),
		".fox/test-e2e": failingScript("e2e"),
	});
	const up = join(dir, "up.git");
	execFileSync("git", ["clone", "-q", "--bare", seed, up]);
	const clone = join(dir, "clone");
	execFileSync("git", ["clone", "-q", "-o", "fox-sync", up, clone]);

	const r = await runDaily(
		emptyHomeSandbox(),
		clone,
		"repo",
		join(dir, "state"),
	);
	assert.equal(r.ran, true, JSON.stringify(r));
	if (!r.ran) return;
	const stored = parseDailyResult(JSON.parse(JSON.stringify(r.result)));
	assert.ok(stored, "the record parses");
	for (const kind of ["unit", "e2e"] as const) {
		const parts: DailyPart[] = [r.result[kind], stored[kind]];
		for (const part of parts) {
			assert.equal(part.ok, false, kind);
			assert.equal(part.fail, 2, kind);
			const tail = part.tail;
			assert.ok(tail.length <= DAILY_TAIL, `${kind}: ${tail.length}`);
			for (const want of [
				`${kind} keepalive redials`,
				`${kind}-connects=1`,
				`${kind} list is newest first`,
				`${kind}-expected-other-id`,
				`${kind}-actual-other-id`,
			])
				assert.ok(
					tail.includes(want),
					`${kind}: tail lacks ${JSON.stringify(want)}:\n${tail}`,
				);
			assert.match(tail, new RegExp(`${kind} output end`), kind);
		}
	}
});
