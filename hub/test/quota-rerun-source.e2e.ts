/**
 * FOX-81: the last three timers set for a computed moment (the 工單 list's
 * standby, <fox-quota>'s reset, the runner's quota and resume timer) are
 * gone; each re-runs on the shared RERUN_MS instead.
 *
 * Not a *.test.ts: only .fox/test-e2e runs it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const src = (p: string) => readFileSync(`${ROOT}${p}`, "utf8");
/** The source without comments, so a comment naming a token does not count. */
const code = (p: string) =>
	src(p)
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:])\/\/.*$/gm, "$1");

test("no timeout for a computed moment is left in <fox-quota>, the 工單 list's standby or the runner's quota; <fox-quota> has no TICK_MS; all three use the shared RERUN_MS [FOX-81 AC7]", () => {
	const problems: string[] = [];

	const quota = code("hub/web/src/quota.ts");
	if (/\bTICK_MS\b/.test(quota)) problems.push("quota.ts: TICK_MS");
	if (/\bsetTimeout\s*\(/.test(quota)) problems.push("quota.ts: setTimeout");
	if (!/\bRERUN_MS\b|\brerunWhile\s*\(/.test(quota))
		problems.push("quota.ts: neither RERUN_MS nor rerunWhile");

	const list = code("hub/web/src/ticket-list.ts");
	if (/#standbyTimers\b/.test(list))
		problems.push("ticket-list.ts: #standbyTimers");
	if (/\bsetTimeout\s*\(/.test(list))
		problems.push("ticket-list.ts: setTimeout");
	if (!/\bRERUN_MS\b|\brerunWhile\s*\(/.test(list))
		problems.push("ticket-list.ts: neither RERUN_MS nor rerunWhile");
	const util = code("hub/web/src/ticket-util.ts");
	if (
		!/\bRERUN_MS\b|\brerunWhile\s*\(/.test(quota + list) ||
		!/setInterval\s*\(\s*\w+\s*,\s*RERUN_MS\s*\)/.test(util)
	)
		problems.push("rerunWhile (ticket-util.ts) does not run on RERUN_MS");

	const runner =
		code("runner/src/runner.ts") + code("runner/src/runner/quota-watch.ts");
	if (/\bnextChange\s*\(/.test(runner))
		problems.push("runner.ts / quota-watch.ts: nextChange(");
	if (/2\s*\*\*\s*31\s*-\s*1/.test(runner))
		problems.push("runner.ts / quota-watch.ts: a 2 ** 31 - 1 timeout");
	if (/#quotaTimer\b[^;\n]*=\s*setTimeout/.test(runner))
		problems.push("runner.ts: #quotaTimer is a setTimeout");
	if (
		!/import\s*\{[^}]*\bRERUN_MS\b[^}]*\}\s*from\s*["'](@fox\/shared|[./]+shared\/src[^"']*)["']/.test(
			runner,
		)
	)
		problems.push("runner.ts: does not import RERUN_MS from shared");

	assert.deepEqual(problems, []);
});
