import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { generateSigningKey, importPublicKey } from "@fox/shared";
import { Repos } from "../src/runner/repos.ts";
import type { Runner } from "../src/runner.ts";
import { signedRepo } from "./fixtures/repos.ts";
import { git, gitRepo } from "./fixtures/util.ts";

test("two first uses of a repo at once: both wait for the one clone", async (t) => {
	const tmp = await mkdtemp(join(tmpdir(), "fox-repo-clone-"));
	t.after(() => rm(tmp, { recursive: true, force: true }));
	const url = join(tmp, "up");
	gitRepo(url, { "README.md": "x\n" });
	const key = await generateSigningKey();
	const pub = await importPublicKey(key.pub);
	const repo = await signedRepo(key, {
		name: "demo-app",
		path: "work/demo-app",
		url,
		deploy: "",
	});
	const logs: string[] = [];
	const repos = new Repos({
		o: {},
		home: tmp,
		keyOf: () => pub,
		log: (line: string) => logs.push(line),
		ticketCall: async () => repo,
	} as unknown as Runner);
	repos.hubRepos = [repo];
	const use = async () => {
		assert.equal(await repos.cloneProblem("demo-app"), undefined);
		git(repos.dir("demo-app"), "rev-parse", "HEAD");
	};
	await Promise.all([use(), use()]);
	assert.equal(logs.length, 1, "cloned once");
});
