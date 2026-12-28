/**
 * FOX-24, FOX-71: what the browser e2e tests do on each runner role. Each test
 * runs e2e-pairing.test.ts (the file with the Chromium tests and the #22 hub
 * tests) in a child process with the same flags as .fox/test-e2e, and
 * reads its TAP:
 * - NOVA without Playwright's Chromium (an empty PLAYWRIGHT_BROWSERS_PATH):
 *   the browser tests fail and say how to install it.
 * - The Rho runner (RUNNER_ROLE=rho) runs them like NOVA (FOX-71): without
 *   Chromium they fail the same way; with it they run and pass, none skipped.
 * The child's output is only read, never printed, so its [FOX-N ACn] names do not
 * count as this run's.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { INSTALL_HINT } from "./fixtures/browser.ts";
import { childTestEnv } from "./fixtures/util.ts";

const RUNNER = fileURLToPath(new URL("..", import.meta.url));
const BROWSER_SUITE = "the web UI in headless Chromium";
/** How many tests that suite has. */
const BROWSER_TESTS = 10;
/** How many other tests (the #22 hub tests) e2e-pairing.test.ts has. */
const OTHER_TESTS = 9;

function runPairingSuite(
	env: Record<string, string | undefined>,
	extra: string[] = [],
): Promise<{ code: number | null; out: string }> {
	const e = childTestEnv(env);
	for (const [k, v] of Object.entries(env)) if (v === undefined) delete e[k];
	return new Promise((resolve, reject) => {
		const child = spawn(
			"npx",
			[
				"tsx",
				"--test",
				"--test-concurrency=1",
				"--test-timeout=300000",
				"--test-reporter=tap",
				...extra,
				"test/e2e-pairing.test.ts",
			],
			{ cwd: RUNNER, env: e, stdio: ["ignore", "pipe", "pipe"] },
		);
		let out = "";
		child.stdout.on("data", (c) => {
			out += c;
		});
		child.stderr.on("data", (c) => {
			out += c;
		});
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, out }));
	});
}
/** For assertion messages: the end of the child's output, its [FOX-N ACn] tags defused. */
const tail = (out: string) => out.slice(-4000).replaceAll("[FOX-", "[fox-");
/** TAP result lines of the browser tests (tickets FOX-24, FOX-23, FOX-25: tagged [FOX-24 ACn] / [FOX-23 ACn] / [FOX-25 ACn]). */
const browserLines = (out: string) =>
	out
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => /^(not )?ok \d+ - .*\[FOX-2[345] AC\d/.test(l));
const count = (out: string, what: string) =>
	Number(out.match(new RegExp(`^# ${what} (\\d+)`, "m"))?.[1] ?? Number.NaN);

let noBrowsers: string;
before(async () => {
	noBrowsers = await mkdtemp(join(tmpdir(), "fox-no-browsers-"));
});
after(async () => {
	await rm(noBrowsers, { recursive: true, force: true });
});

/** Both runner roles run the same browser tests (FOX-71: the Rho no longer skips them). */
const ROLES = [
	{ role: "NOVA", RUNNER_ROLE: undefined },
	{ role: "the Rho runner", RUNNER_ROLE: "rho" },
] as const;

/** Every browser test failed with the install command in its message. */
function assertInstallHint(code: number | null, out: string) {
	assert.notEqual(code, 0, tail(out));
	const lines = browserLines(out);
	assert.equal(lines.length, BROWSER_TESTS, tail(out));
	for (const l of lines) assert.match(l, /^not ok /, tail(out));
	assert.equal(
		out.split(INSTALL_HINT).length - 1,
		BROWSER_TESTS,
		"each test says it",
	);
	assert.ok(
		out.includes("cd runner && npx playwright install chromium"),
		tail(out),
	);
	assert.equal(count(out, "fail"), BROWSER_TESTS, tail(out));
}

describe("browser tests where Chromium is missing (FOX-24, FOX-71)", () => {
	const tags = { NOVA: "[FOX-24 AC6]", "the Rho runner": "[FOX-71 AC2]" };
	for (const { role, RUNNER_ROLE } of ROLES)
		test(`as ${role} without Playwright's Chromium the browser tests fail and print the install command ${tags[role]}`, async () => {
			const { code, out } = await runPairingSuite(
				{ PLAYWRIGHT_BROWSERS_PATH: noBrowsers, RUNNER_ROLE },
				[`--test-name-pattern=${BROWSER_SUITE}`],
			);
			assertInstallHint(code, out);
		});
});

describe("browser tests on the Rho runner with Chromium installed (FOX-71)", () => {
	test("as the Rho runner (RUNNER_ROLE=rho) e2e-pairing.test.ts runs every browser test and they pass, none skipped, and the other tests pass too [FOX-71 AC1]", async () => {
		const { code, out } = await runPairingSuite({
			RUNNER_ROLE: "rho",
		});
		assert.equal(code, 0, tail(out));
		assert.doesNotMatch(out, /# SKIP/, tail(out));
		assert.doesNotMatch(out, /Rho 不跑瀏覽器測試/, tail(out));
		const lines = browserLines(out);
		assert.equal(lines.length, BROWSER_TESTS, tail(out));
		for (const l of lines) assert.match(l, /^ok \d+ - /, tail(l));
		const others = out
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => /^(not )?ok \d+ - .*\[FOX-22 AC\d+\]/.test(l));
		assert.equal(others.length, OTHER_TESTS, tail(out));
		for (const l of others) assert.match(l, /^ok /, tail(l));
		assert.equal(count(out, "skipped"), 0, tail(out));
		assert.equal(count(out, "fail"), 0, tail(out));
		assert.equal(count(out, "pass"), BROWSER_TESTS + OTHER_TESTS, tail(out));
	});
});
