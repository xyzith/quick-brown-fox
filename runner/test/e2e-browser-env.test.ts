/**
 * FOX-24: without Playwright's Chromium (an empty PLAYWRIGHT_BROWSERS_PATH) the
 * browser e2e tests fail and say how to install it; they are never skipped.
 * Runs the browser suite of e2e-pairing.test.ts in a child process with the
 * same flags as .fox/test-e2e and reads its TAP. The child's output is
 * only read, never printed, so its [FOX-N ACn] names do not count as this run's.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { INSTALL_HINT } from "./fixtures/browser.ts";
import { childTestEnv } from "./fixtures/util.ts";

const RUNNER = fileURLToPath(new URL("..", import.meta.url));
const BROWSER_SUITE = "the web UI in headless Chromium";
/** How many tests that suite has. */
const BROWSER_TESTS = 10;

/** The browser suite of e2e-pairing.test.ts where no Chromium is installed. */
function runPairingSuite(): Promise<{ code: number | null; out: string }> {
	const env = childTestEnv({ PLAYWRIGHT_BROWSERS_PATH: noBrowsers });
	return new Promise((resolve, reject) => {
		const child = spawn(
			"npx",
			[
				"tsx",
				"--test",
				"--test-concurrency=1",
				"--test-timeout=300000",
				"--test-reporter=tap",
				`--test-name-pattern=${BROWSER_SUITE}`,
				"test/e2e-pairing.test.ts",
			],
			{ cwd: RUNNER, env, stdio: ["ignore", "pipe", "pipe"] },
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

test("without Playwright's Chromium the browser tests fail and print the install command [FOX-24 AC6]", async () => {
	const { code, out } = await runPairingSuite();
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
});
