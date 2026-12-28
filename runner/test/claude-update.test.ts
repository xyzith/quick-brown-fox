import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ClaudeUpdater, UPDATE_TIMEOUT_MS } from "../src/claude-update.ts";
import { processAlive } from "./fixtures/cancel-cleanup.ts";
import { claudeUpdates } from "./fixtures/claude-update.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

let tmp: string;
before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-claude-update-"));
});
after(() => rm(tmp, { recursive: true, force: true }));

test("a hung update is given 5 minutes by default", () => {
	assert.equal(UPDATE_TIMEOUT_MS, 5 * 60_000);
});

test("no second update while one runs; stop() kills it and logs no failure", async () => {
	const u = await claudeUpdates(join(tmp, "hang"), {
		version: "9.8.1",
		mode: "hang",
	});
	const logs: string[] = [];
	const versions: (string | undefined)[] = [];
	const updater: ClaudeUpdater = new ClaudeUpdater(u.claude, {
		cwd: tmp,
		intervalMs: 50,
		onVersion: () => versions.push(updater.version),
		log: (m) => logs.push(m),
	});
	updater.start();
	const [first] = await waitFor(async () => {
		const runs = await u.runs();
		return runs.length > 0 && runs;
	}, "the update started");
	await sleep(500);
	assert.equal((await u.runs()).length, 1);
	await updater.stop();
	assert.ok(first);
	await waitFor(() => !processAlive(first.pid), "its process is gone");
	assert.deepEqual(versions, ["9.8.1"]);
	assert.deepEqual(logs, []);
});

test("a claude that is not there is only logged", async () => {
	const logs: string[] = [];
	const updater = new ClaudeUpdater(
		{ bin: join(tmp, "no-claude") },
		{ cwd: tmp, onVersion: () => assert.fail(), log: (m) => logs.push(m) },
	);
	updater.start();
	await waitFor(() => logs.length === 3, "all three calls logged");
	await updater.stop();
	assert.match(logs[1] ?? "", /^claude update failed: .*ENOENT/);
});
