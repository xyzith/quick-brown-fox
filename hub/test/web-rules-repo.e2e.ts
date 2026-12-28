/**
 * FOX-51 AC7, FOX-63 AC4 and FOX-58 AC7: the repo as it is passes its own checks from
 * the root. Not a *.test.ts, so the hub's npm test (which this spawns) does
 * not run it again; .fox/test-e2e finds it, next to web-rules.e2e.ts,
 * which checks the lists against the code. The runner package's tests are the unit
 * and e2e runs themselves (#63 decision D1).
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

test("in the current repo the doc check, npm test (shared, hub), npm run typecheck and npx biome check pass from the root [FOX-51 AC7] [FOX-63 AC4] [FOX-58 AC7]", {
	timeout: 600_000,
}, async () => {
	// One after another: the Rho runs this too, and several tsc runs at once
	// are heavy there.
	const failed: string[] = [];
	for (const [bin, ...args] of [
		["node", ".claude/scripts/check/doc-check/check.mjs"],
		["npm", "test", "-w", "shared", "-w", "hub", "--silent"],
		["npm", "run", "typecheck", "--silent"],
		["npx", "biome", "check"],
	]) {
		try {
			await run(bin, args, { cwd: ROOT, maxBuffer: 64 << 20 });
		} catch (err) {
			const e = err as { message?: string; stdout?: string; stderr?: string };
			failed.push(
				`${[bin, ...args].join(" ")} failed: ${e.message}\n${(e.stdout ?? "").slice(-4000)}\n${(e.stderr ?? "").slice(-4000)}`,
			);
		}
	}
	assert.deepEqual(failed, []);
});
