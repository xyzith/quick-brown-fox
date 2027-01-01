import assert from "node:assert/strict";
import { test } from "node:test";
import { childTestEnv, run } from "./fixtures/util.ts";

for (const fixture of ["util.ts", "box.ts"])
	test(`a test that imports fixtures/${fixture} does not inherit CLAUDE_CONFIG_DIR (FOX-394)`, async () => {
		const url = new URL(`./fixtures/${fixture}`, import.meta.url).href;
		const r = await run(
			process.execPath,
			[
				"--import",
				import.meta.resolve("tsx"),
				"--input-type=module",
				"-e",
				`await import(${JSON.stringify(url)});
				console.log(process.env.CLAUDE_CONFIG_DIR ?? "unset");`,
			],
			{ env: childTestEnv({ CLAUDE_CONFIG_DIR: "/srv/claude" }) },
		);
		assert.equal(r.stdout.trim(), "unset", r.stderr);
	});
