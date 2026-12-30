import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { RESTART_FILE, Runner } from "../src/runner.ts";
import { homeIn } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
let tmp = "";
after(() => rm(tmp, { recursive: true, force: true }));

test("a deploy's restart request: the runner stops and calls onRestart, once, and removes the file", async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-restart-"));
	const paths = {
		configDir: join(tmp, "config"),
		stateDir: join(tmp, "state"),
	};
	let restarts = 0;
	const runner = new Runner({
		home: homeIn(tmp),
		paths,
		// Nothing listens there: the hub stays unreachable, which is fine here.
		hubUrl: "ws://127.0.0.1:9/runner/ws",
		hubHeaders: () => ({}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		onRestart: () => restarts++,
		restartCheckMs: 30,
	});
	await runner.start();
	try {
		await new Promise((r) => setTimeout(r, 100));
		assert.equal(restarts, 0, "no request, no restart");
		const file = join(paths.stateDir, RESTART_FILE);
		await writeFile(file, "");
		for (let i = 0; i < 100 && !restarts; i++)
			await new Promise((r) => setTimeout(r, 20));
		assert.equal(restarts, 1);
		assert.equal(existsSync(file), false);
		await new Promise((r) => setTimeout(r, 100));
		assert.equal(restarts, 1);
	} finally {
		await runner.stop();
	}
});
