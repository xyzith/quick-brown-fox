import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dailyPart } from "../src/daily.ts";
import {
	cloudRepoName,
	runTestJobInCloud,
	suiteResult,
} from "../src/daily-cloud.ts";
import { git, gitRepo } from "./fixtures/util.ts";

test("the cloud finds a repo by its Git URL's last part, not its listed name (FOX-322)", () => {
	for (const url of [
		"git@git.example.com:o/other-repo.git",
		"https://git.example.com/o/other-repo",
		"https://git.example.com/o/other-repo.git/",
		"/srv/git/other-repo.git",
	])
		assert.equal(cloudRepoName(url), "other-repo", url);
});

test("a URL without a usable name is refused (FOX-322)", () => {
	for (const url of ["", "/srv/-x.git", "/srv/a b.git"])
		assert.throws(() => cloudRepoName(url), /Git URL/, url);
});

test("a ticket's file the cloud cannot run is refused before the task starts (FOX-322)", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "fox-cloud-files-"));
	try {
		const origin = gitRepo(join(tmp, "origin"), {
			"test/a.test.ts": "",
			"test/it's.test.ts": "",
		});
		const top = join(tmp, "clone");
		git(tmp, "clone", "-q", "-o", "fox-sync", origin, top);
		const commit = git(origin, "rev-parse", "HEAD");
		const run = (file: string) => {
			git(origin, "update-ref", "refs/fox/test/j1", commit);
			return runTestJobInCloud(
				top,
				{
					// Reading the Git URL is the first step of starting the task.
					task: { url: "http://127.0.0.1:1/", token: "t" },
					gitUrl: async () => {
						throw new Error("starting");
					},
					log: () => {},
				},
				{ job: "j1", ticket: 1, kind: "e2e", commit, files: [file] },
			);
		};
		for (const f of ["../a.test.ts", "/a.test.ts", "-a", "test/it's.test.ts"])
			await assert.rejects(run(f), /not a path the Claude cloud can take/, f);
		await assert.rejects(run("test/gone.test.ts"), /does not exist/);
		for (const f of ["test/a.test.ts", "./test/../test/a.test.ts"])
			await assert.rejects(run(f), /did not start: starting/, f);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("a suite the cloud script stopped at its limit is timed out, with the counts so far (FOX-322)", () => {
	const out =
		"ok 1 - a\nnot ok 2 - b\n# stopped: the time limit of the whole run\n";
	const { ok, timedOut, pass, fail } = suiteResult({ out, code: 124 });
	assert.deepEqual(
		{ ok, timedOut, pass, fail },
		{ ok: false, timedOut: true, pass: 1, fail: 1 },
	);
	const part = dailyPart(suiteResult({ out, code: 124 }));
	assert.equal(part.timedOut, true);
	assert.match(part.tail, /killed at the time limit/);
	assert.ok(!("timedOut" in dailyPart(suiteResult({ out, code: 1 }))));
});
