/**
 * FOX-124: the daily full test of main runs each suite under its own limit,
 * DAILY_TEST_TIMEOUT_MS (60 min), not the ticket sessions' 28 min. Scaled
 * time: one hub and one runner whose limits are a few seconds (Runner
 * options `ticketTestTimeoutMs` / `dailyTestTimeoutMs`); the hub asks the
 * runner for a daily run (the frame its daily timer sends) of a clone of
 * a bare `fox-sync` whose fake `.fox/test-*` sleep: unit outlasts the
 * ticket limit but not the daily one, e2e outlasts the daily one.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Repo } from "@fox/shared";
import { DailyStore } from "../../hub/src/daily.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import * as ticketRun from "../src/ticket-run.ts";
import { jwt } from "./fixtures/access.ts";
import { startHub } from "./fixtures/hub.ts";
import { gitRepo, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const REL = "work/fox";
const repos: Repo[] = [{ name: "fox", path: REL }];

/** Scaled limits: the ticket one is 28/60 of the daily one. */
const DAILY = 10_000;
const TICKET = Math.round((DAILY * 28) / 60);
/** Past the ticket limit, under the daily one, with seconds to spare either side. */
const UNDER = Math.round((DAILY * 40) / 60);
/** Past the daily limit. */
const OVER = DAILY + 10_000;

const dirs: string[] = [];
after(async () => {
	for (const d of dirs) await rm(d, { recursive: true, force: true });
});

test("the daily full test's limit is DAILY_TEST_TIMEOUT_MS = 60 min, apart from the ticket sessions' TICKET_TEST_TIMEOUT_MS = 28 min [FOX-124 AC6]", () => {
	assert.equal(ticketRun.DAILY_TEST_TIMEOUT_MS, 60 * 60_000);
	assert.equal(ticketRun.TICKET_TEST_TIMEOUT_MS, 28 * 60_000);
});

test("scaled: in a daily run, a suite that outlasts the ticket limit but ends under the daily one keeps its real pass/fail counts; one that outlasts the daily limit is killed at it and its part marked timedOut [FOX-124 AC6]", {
	timeout: 60_000,
}, async () => {
	const dir = await mkdtemp(join(tmpdir(), "fox-daily-limit-"));
	dirs.push(dir);
	const seed = gitRepo(join(dir, "seed"), {
		".fox/test-unit": [
			"#!/usr/bin/env bash",
			`sleep ${UNDER / 1000}`,
			'echo "ok 1 - unit a"',
			'echo "ok 2 - unit b"',
			'echo "not ok 3 - unit c"',
			'echo "1..3"',
			'echo "# pass 2"',
			'echo "# fail 1"',
			"exit 1",
			"",
		].join("\n"),
		".fox/test-e2e": [
			"#!/usr/bin/env bash",
			'echo "ok 1 - e2e early"',
			`sleep ${OVER / 1000}`,
			'echo "ok 2 - e2e late"',
			'echo "1..2"',
			'echo "# pass 2"',
			'echo "# fail 0"',
			"",
		].join("\n"),
	});
	const up = join(dir, "up.git");
	execFileSync("git", ["clone", "-q", "--bare", seed, up]);
	const home = join(dir, "home");
	await mkdir(join(home, "work"), { recursive: true });
	execFileSync("git", ["clone", "-q", "-o", "fox-sync", up, join(home, REL)]);

	const paths = {
		configDir: join(dir, "config"),
		stateDir: join(dir, "state"),
	};
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	const runners = new RunnerStore(join(dir, "hub.db"));
	runners.add(
		(await loadOrCreateRunnerKey(paths.configDir)).pub,
		"NOVA",
		"nova",
	);
	const daily = new DailyStore(join(dir, "hub.db"));
	const hub = await startHub({ runners, daily, repos });
	const runner = new Runner({
		paths,
		repos,
		home,
		hubUrl: `${hub.base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "runner.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		quotaProbeIdleMs: 3_600_000,
		ticketTestTimeoutMs: TICKET,
		dailyTestTimeoutMs: DAILY,
	});
	try {
		await runner.start();
		await waitFor(
			() => hub.relay.runnerState("nova").autoStart !== undefined,
			"runner online",
		);
		const t0 = performance.now();
		hub.relay.toRunner("nova", { t: "daily", repo: "fox" });
		const rec = await waitFor(
			() => daily.list()[0],
			"the daily record",
			UNDER + OVER + 20_000,
		);
		const ms = performance.now() - t0;
		// unit: past the ticket limit, under the daily one: real counts.
		assert.equal(rec.unit.timedOut, undefined, rec.unit.tail);
		assert.equal(rec.unit.pass, 2, rec.unit.tail);
		assert.equal(rec.unit.fail, 1, rec.unit.tail);
		assert.deepEqual(rec.unit.failed, ["unit c"]);
		// e2e: past the daily limit: killed at it, marked timed out.
		assert.equal(rec.e2e.timedOut, true, rec.e2e.tail);
		assert.equal(rec.e2e.ok, false);
		assert.ok(
			ms >= UNDER + DAILY && ms < UNDER + OVER,
			`e2e killed at the ${DAILY}ms daily limit, before its ${OVER}ms end (whole run ${ms}ms)`,
		);
	} finally {
		await runner.stop();
		hub.made.close();
		hub.server.close();
		daily.close();
		runners.close();
	}
});
