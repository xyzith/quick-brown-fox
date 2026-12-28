/**
 * FOX-74 end to end: the runner that runs a 驗收 updates its own code only by
 * following the hub's version (followHub), like every other runner: no
 * RUNNER_APP in deploy.env, no deploy/runner-app.sh. The deploy runs the
 * repo's real `deploy/*` (the repo's signed deploy script `deploy/deploy.sh`,
 * FOX-128) with stubs for ssh, scp,
 * sudo, systemctl and npm on PATH, in a temp home (DEPLOY_HOST=local); the
 * runner's own checkout (`app`) is a temp clone, never the code under test.
 * This file names the two old setting strings on purpose (FOX-74 D1).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	finishAppClone,
	finishDevice,
	finishDone,
	finishHandIn,
	finishHolds,
	finishHubHost,
	finishHubRestart,
	finishRunner,
	finishSeedDeploy,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishUpMain,
	finishWithEnv,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { git, waitFor } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SELF = relative(ROOT, fileURLToPath(import.meta.url));
/** The old setting and script, spelled once (AC4 scans for them). */
const OLD_VAR = "RUNNER_APP";
const OLD_SCRIPT = "runner-app.sh";
/** Quick Brown Fox's deploy script as the Repos tab holds it (FOX-128). */
const DEPLOY = "deploy/deploy.sh";

before(async () => {
	await finishSetup("fox-e2e-deploy-follow-");
});

afterEach(finishTeardown);

describe("the 驗收 runner follows the hub's version like every runner (FOX-74)", () => {
	test("a runner on an independent checkout, deploy.env without the old setting, accepts a ticket with a deploy: the hub moves to the new commit; after the hub restarts the runner fast-forwards its checkout there and restarts exactly once, with no runner-app script [FOX-74 AC1]", async () => {
		const w = await finishWorld({ seed: finishSeedDeploy, deploy: DEPLOY });
		const host = await finishHubHost(w, "nova", "DEPLOY_HOST=local\n");
		const old = finishUpMain(w);
		w.hubCommit = old;
		const app = await finishAppClone(w, "nova", old);
		/** The app checkout's HEAD at each restart. */
		const restarts: string[] = [];
		await finishWithEnv(host.env, async () => {
			const r = await finishRunner(w, "nova", {
				app: { dir: app },
				onRestart: () => {
					restarts.push(git(app, "rev-parse", "HEAD"));
				},
				restartCheckMs: 100,
			});
			const d = await finishDevice(w);
			const h = await finishHandIn(w, "nova", "部署", "deploy-me.txt", "x\n");
			await d.accept(finishTicket(w, h.id));
			await finishDone(w, h.id, 60_000);
			const sha = finishUpMain(w);
			assert.notEqual(sha, old);
			assert.equal(git(host.hubDir, "rev-parse", "HEAD"), sha, "hub moved");
			assert.match(
				await readFile(host.calls, "utf8"),
				/^sudo systemctl restart fox$/m,
				"hub restarted",
			);
			// The hub comes back on the new commit; the runner reconnects.
			w.hubCommit = sha;
			await finishHubRestart(w, r, "nova");
			await waitFor(() => restarts.length > 0, "the runner restarted", 30_000);
			assert.deepEqual(
				restarts,
				[sha],
				"restarted once, into its checkout fast-forwarded to the hub's commit",
			);
			assert.equal(git(app, "rev-parse", "HEAD"), sha);
			delete w.live.nova;
			await waitFor(() => !w.relay.runnerState("nova").online, "runner gone");
			let again = 0;
			await finishRunner(w, "nova", {
				app: { dir: app },
				onRestart: () => {
					again++;
				},
				restartCheckMs: 100,
			});
			await waitFor(
				() => w.relay.runnerCommit("nova") === sha,
				"the runner reports the new commit",
			);
			await finishHolds(() => again === 0, "no second restart", 1_500);
			const deployLog = await readFile(
				join(w.paths.nova.stateDir, "deploys", `ticket-${h.id}.log`),
				"utf8",
			);
			assert.doesNotMatch(deployLog, /runner app/, "no runner-app script ran");
		});
		assert.ok(
			!existsSync(join(ROOT, "deploy", OLD_SCRIPT)),
			`deploy/${OLD_SCRIPT} is gone`,
		);
		assert.ok(
			!existsSync(join(w.clones.nova, "deploy", OLD_SCRIPT)),
			"the deployed repo has no runner-app script",
		);
	});

	test("the 驗收 runner's checkout has an uncommitted edit: 驗收 is done and the hub is on the new commit, the checkout is untouched, the log says why it does not follow, and it does not restart [FOX-74 AC3]", async () => {
		const w = await finishWorld({ seed: finishSeedDeploy, deploy: DEPLOY });
		const host = await finishHubHost(w, "nova", "DEPLOY_HOST=local\n");
		const old = finishUpMain(w);
		w.hubCommit = old;
		const app = await finishAppClone(w, "nova", old);
		await writeFile(join(app, "a.txt"), "uncommitted\n");
		let restarts = 0;
		await finishWithEnv(host.env, async () => {
			const r = await finishRunner(w, "nova", {
				app: { dir: app },
				onRestart: () => {
					restarts++;
				},
				restartCheckMs: 100,
			});
			const d = await finishDevice(w);
			const h = await finishHandIn(w, "nova", "部署", "deploy-me.txt", "x\n");
			await d.accept(finishTicket(w, h.id));
			await finishDone(w, h.id, 60_000);
			const sha = finishUpMain(w);
			assert.notEqual(sha, old);
			assert.equal(git(host.hubDir, "rev-parse", "HEAD"), sha, "hub moved");
			w.hubCommit = sha;
			await finishHubRestart(w, r, "nova");
			const why = (l: string) =>
				/not following/.test(l) && /uncommitted/.test(l);
			await waitFor(
				() => restarts > 0 || w.logs.nova.some(why),
				"a restart or the reason it does not follow",
				30_000,
			);
			assert.equal(restarts, 0, "never restarted into the old code");
			assert.ok(w.logs.nova.some(why), w.logs.nova.join("\n"));
			await finishHolds(() => restarts === 0, "still no restart", 1_500);
			assert.equal(git(app, "rev-parse", "HEAD"), old, "checkout not moved");
			assert.equal(
				await readFile(join(app, "a.txt"), "utf8"),
				"uncommitted\n",
				"the edit is still there",
			);
		});
	});

	test("the repo no longer uses the old setting or script: deploy/runner-app script gone; outside this file, no code, test, rule or unit file names them [FOX-74 AC4]", async () => {
		assert.ok(
			!existsSync(join(ROOT, "deploy", OLD_SCRIPT)),
			`deploy/${OLD_SCRIPT} still exists`,
		);
		const files = execFileSync(
			"git",
			["-C", ROOT, "ls-files", "--cached", "--others", "--exclude-standard"],
			{ encoding: "utf8" },
		)
			.split("\n")
			.filter(
				(f) =>
					f &&
					f !== SELF &&
					!f.startsWith(".claude/refs/") &&
					!f.startsWith(".claude/skills/") &&
					f !== "AGENTS.md" &&
					!f.endsWith("package-lock.json") &&
					existsSync(join(ROOT, f)),
			);
		const hits: string[] = [];
		for (const f of files) {
			const text = await readFile(join(ROOT, f), "utf8").catch(() => "");
			for (const word of [OLD_VAR, OLD_SCRIPT])
				if (text.includes(word)) hits.push(`${f}: ${word}`);
		}
		assert.deepEqual(hits, []);
	});
});
