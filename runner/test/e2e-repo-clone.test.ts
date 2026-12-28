/**
 * FOX-128 end to end, cloning: a runner reads no repo list file; it gets
 * the hub's repos and clones one only when a ticket (or a new chat) of
 * it starts and it has no clone at `<home>/<path>`, after checking the
 * owner's signature on the settings against its own devices.json. A
 * failed clone, unsigned settings or settings the hub changed behind the
 * signature refuse the start (D1: the ticket goes blocked naming why) and
 * leave no directory. Each test its own hub with one runner
 * (`fixtures/repo-world.ts`).
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import {
	repoAdded,
	repoDevice,
	repoReady,
	repoRunner,
	repoSays,
	repoSetup,
	repoStatus,
	repoTamper,
	repoTeardown,
	repoTicket,
	repoUnsigned,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { git, sleep, waitFor } from "./fixtures/util.ts";

const APP = { name: "demo-app", path: "work/demo-app" };

before(async () => {
	await repoSetup("fox-e2e-repo-clone-");
});
afterEach(repoTeardown);

describe("a runner clones a repo it lacks when work on it starts (FOX-128)", () => {
	test("no clone yet: the receive of the list clones nothing; the ticket's start clones it to <home>/<path> with remote fox-sync and the ticket runs [FOX-128 AC2]", async () => {
		const w = await repoWorld();
		await repoAdded(w, { ...APP, url: w.up });
		await repoRunner(w);
		const dir = join(w.home, APP.path);
		await sleep(500);
		assert.ok(!existsSync(dir), "no clone before any work needs it");
		const id = await repoReady(w, "需要 clone", APP.name);
		await repoStatus(w, id, "running");
		assert.equal(repoTicket(w, id).ranOn, "nova");
		assert.equal(git(dir, "remote"), "fox-sync");
		assert.equal(git(dir, "remote", "get-url", "fox-sync"), w.up);
		assert.equal(git(dir, "rev-parse", "HEAD"), git(w.up, "rev-parse", "main"));
		// The session works in a worktree of that clone.
		const sid = repoTicket(w, id).sessions.at(-1) as string;
		const wt = join(w.paths.stateDir, "worktrees", sid);
		await waitFor(() => existsSync(wt), "the session's worktree");
		assert.equal(
			git(wt, "rev-parse", "--path-format=absolute", "--git-common-dir"),
			join(dir, ".git"),
		);
	});

	test("no clone yet: a new chat in the repo's path clones it first [FOX-128 AC2]", async () => {
		const w = await repoWorld();
		await repoAdded(w, { ...APP, url: w.up });
		await repoRunner(w);
		const d = await repoDevice(w);
		await d.waitOnline("nova");
		const dir = join(w.home, APP.path);
		const { sessionId } = await d.request<
			{ sessionId: string },
			"session.create"
		>("session.create", { cwd: APP.path, prompt: "hello" });
		assert.ok(sessionId);
		await waitFor(() => existsSync(join(dir, ".git")), "cloned");
		assert.equal(git(dir, "remote", "get-url", "fox-sync"), w.up);
	});

	test("the clone fails (no such repo): the ticket is blocked saying clone failed, no directory left behind [FOX-128 AC3]", async () => {
		const w = await repoWorld();
		await repoAdded(w, { ...APP, url: join(w.dir, "missing.git") });
		await repoRunner(w);
		const id = await repoReady(w, "clone 會失敗", APP.name);
		await repoStatus(w, id, "blocked");
		await repoSays(w, id, /clone failed/i);
		assert.ok(!existsSync(join(w.home, APP.path)), "no half-made clone");
		assert.equal(repoTicket(w, id).sessions.length, 0, "no session started");
	});

	test("the hub changed the signed URL or path: the runner refuses to clone, the ticket is blocked naming the signature [FOX-128 AC8]", async () => {
		const w = await repoWorld();
		const evil = join(w.dir, "evil.git");
		git(w.dir, "clone", "-q", "--bare", w.up, evil);
		await repoAdded(w, { ...APP, url: w.up });
		repoTamper(w, APP.name, { url: evil });
		await repoRunner(w);
		const id = await repoReady(w, "URL 被改", APP.name);
		await repoStatus(w, id, "blocked");
		await repoSays(w, id, /signature/i);
		assert.ok(!existsSync(join(w.home, APP.path)), "not cloned");

		const OTHER = { name: "other-app", path: "work/other-app" };
		await repoAdded(w, { ...OTHER, url: w.up });
		repoTamper(w, OTHER.name, { path: "work/moved-app" });
		const id2 = await repoReady(w, "path 被改", OTHER.name);
		await repoStatus(w, id2, "blocked");
		await repoSays(w, id2, /signature/i);
		assert.ok(!existsSync(join(w.home, OTHER.path)));
		assert.ok(!existsSync(join(w.home, "work/moved-app")));
	});

	test("an unsigned repo with no clone: the runner refuses to clone it, the ticket is blocked saying not signed [FOX-128 AC10]", async () => {
		const w = await repoWorld();
		repoUnsigned(w, { ...APP, url: w.up });
		await repoRunner(w);
		const id = await repoReady(w, "未簽名沒 clone", APP.name);
		await repoStatus(w, id, "blocked");
		await repoSays(w, id, /not signed/i);
		assert.ok(!existsSync(join(w.home, APP.path)));
	});

	test("an unsigned repo whose clone exists: its ticket starts there as before [FOX-128 AC10]", async () => {
		const w = await repoWorld({ clone: [APP.path] });
		repoUnsigned(w, { ...APP, url: w.up });
		await repoRunner(w);
		const id = await repoReady(w, "未簽名有 clone", APP.name);
		await repoStatus(w, id, "running");
		const sid = repoTicket(w, id).sessions.at(-1) as string;
		const wt = join(w.paths.stateDir, "worktrees", sid);
		await waitFor(() => existsSync(wt), "the session's worktree");
		assert.equal(
			git(wt, "rev-parse", "--path-format=absolute", "--git-common-dir"),
			join(w.home, APP.path, ".git"),
		);
	});
});
