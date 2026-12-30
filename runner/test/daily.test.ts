import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDaily } from "../src/daily.ts";
import {
	DAILY_TEST_TIMEOUT_MS,
	TICKET_TEST_TIMEOUT_MS,
} from "../src/ticket-run.ts";
import { emptyHomeSandbox } from "./fixtures/box.ts";

const git = (cwd: string, ...args: string[]) =>
	execFileSync(
		"git",
		[
			"-C",
			cwd,
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.invalid",
			...args,
		],
		{ encoding: "utf8" },
	).trim();

test("runDaily removes what an earlier run killed with the runner left behind, then runs and cleans up (FOX-70)", async () => {
	const tmp = await mkdtemp(join(tmpdir(), "fox-daily-"));
	const seed = join(tmp, "seed");
	await mkdir(join(seed, ".fox"), { recursive: true });
	git(seed, "init", "-q", "-b", "main");
	for (const kind of ["unit", "e2e"])
		await writeFile(
			join(seed, ".fox", `test-${kind}`),
			'echo "ok 1 - a"\necho "# pass 1"\necho "# fail 0"\n',
		);
	git(seed, "add", ".");
	git(seed, "commit", "-qm", "init");
	const up = join(tmp, "up.git");
	execFileSync("git", ["clone", "-q", "--bare", seed, up]);
	const clone = join(tmp, "clone");
	execFileSync("git", ["clone", "-q", "-o", "fox-sync", up, clone]);
	const state = join(tmp, "state");
	const daily = join(state, "daily");
	await mkdir(daily, { recursive: true });
	// A run killed mid-way: its worktree and setup log are still there.
	const stale = join(daily, "fox-1");
	git(clone, "worktree", "add", "-q", "--detach", stale, "HEAD");
	await writeFile(`${stale}.setup.log`, "x");
	// Another repo's entry is not this run's to remove.
	await mkdir(join(daily, "other-repo-1"));

	const r = await runDaily(emptyHomeSandbox(), clone, "fox", state);
	assert.equal(r.ran, true);
	assert.ok(r.ran && r.result.unit.ok && r.result.unit.pass === 1);
	assert.ok(!existsSync(stale));
	assert.deepEqual(await readdir(daily), ["other-repo-1"]);
	assert.equal(git(clone, "worktree", "list").split("\n").length, 1);

	// Unchanged main with that commit as `last`: nothing runs.
	const again = await runDaily(
		emptyHomeSandbox(),
		clone,
		"fox",
		state,
		git(up, "rev-parse", "main"),
	);
	assert.equal(again.ran, false);
});

test("the daily suites get 60 min each, a ticket session's ticket test 28 (FOX-124)", () => {
	assert.equal(DAILY_TEST_TIMEOUT_MS, 60 * 60_000);
	assert.equal(TICKET_TEST_TIMEOUT_MS, 28 * 60_000);
});
