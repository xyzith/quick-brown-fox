/**
 * FOX-125: two runner unit tests failed in a daily run on a loaded machine
 * (fixed sleeps / short caps), and the daily record's tail had cut off why.
 * AC1 / AC2 run the real unit tests in a child with the load injected from
 * outside (preloads in fixtures/); AC3 runs the daily test with a long TAP
 * output whose failures come early.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DAILY_TAIL, type DailyPart, parseDailyResult } from "@fox/shared";
import { WebSocketServer } from "ws";
import { runDaily } from "../src/daily.ts";
import { HubClient } from "../src/hub-client.ts";
import { childTestEnv, gitRepo, run, waitFor } from "./fixtures/util.ts";

const RUNNER = dirname(dirname(fileURLToPath(import.meta.url)));
const fixture = (f: string) =>
	pathToFileURL(join(RUNNER, "test", "fixtures", f)).href;

const dirs: string[] = [];
after(async () => {
	for (const d of dirs) await rm(d, { recursive: true, force: true });
});

/** One unit test (by exact name) of a runner test file, in a child, with a preload. */
async function unitTest(file: string, pattern: string, preload: string) {
	const r = await run(
		"npx",
		[
			"tsx",
			"--test",
			"--test-reporter=tap",
			"--test-name-pattern",
			pattern,
			file,
		],
		{
			cwd: RUNNER,
			env: childTestEnv({
				NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${fixture(preload)}`,
			}),
		},
	);
	return { ...r, out: `${r.stdout}\n${r.stderr}` };
}

const okLine = (out: string, name: string) =>
	new RegExp(
		`^\\s*ok \\d+ - ${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
		"m",
	).test(out);

test("a silent hub is still dropped and redialed when the event loop is blocked ~1s between drop and redial [FOX-125 AC1]", async () => {
	const name = "a silent hub is dropped and redialed";
	const r = await unitTest(
		"test/hub-client.test.ts",
		`^${name}$`,
		"fox125-block-after-drop.mjs",
	);
	assert.ok(okLine(r.out, name), `the unit test did not pass:\n${r.out}`);
	assert.equal(r.code, 0, r.out);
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

test("the session list test still passes when fake-claude answers the second session only after ~8s [FOX-125 AC2]", async () => {
	const first = "user messages are replayed into the stream";
	const name = "list shows the session with a title, newest first";
	const r = await unitTest(
		"test/sessions.test.ts",
		`^(${first}|${name})$`,
		"fox125-slow-result.mjs",
	);
	assert.ok(okLine(r.out, first), `the set-up test did not pass:\n${r.out}`);
	assert.ok(okLine(r.out, name), `the unit test did not pass:\n${r.out}`);
	assert.equal(r.code, 0, r.out);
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

	const r = await runDaily(clone, "repo", join(dir, "state"));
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
