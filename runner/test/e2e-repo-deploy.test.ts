/**
 * FOX-128 end to end, 驗收's deploy: the repo's deploy script is the
 * owner's signed setting in hub.db, run by the accepting runner in the
 * repo's checkout after merge and push; `.fox/deploy` is never run.
 * Unsigned settings deploy nothing (done, says so); settings the hub
 * changed behind the signature run nothing (驗收 fails). Each test its
 * own hub with one runner that has a clone of the repo
 * (`fixtures/repo-world.ts`).
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import { generateSigningKey, signRepoConfig } from "@fox/shared";
import {
	markerLines,
	markerScript,
	repoAdded,
	repoDevice,
	repoHandIn,
	repoListed,
	repoPut,
	repoReady,
	repoRunner,
	repoSays,
	repoSessionHandIn,
	repoSetup,
	repoStatus,
	repoTamper,
	repoTeardown,
	repoTicket,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { git, sleep } from "./fixtures/util.ts";

const APP = { name: "demo-app", path: "work/demo-app" };

before(async () => {
	await repoSetup("fox-e2e-repo-deploy-");
});
afterEach(repoTeardown);

/** A seed committing a `.fox/deploy` that would write `marker`. */
const seedOldDeploy = (marker: string) => async (work: string) => {
	await mkdir(join(work, ".fox"), { recursive: true });
	await writeFile(
		join(work, ".fox/deploy"),
		`#!/usr/bin/env bash\necho old >> ${JSON.stringify(marker)}\n`,
	);
	await chmod(join(work, ".fox/deploy"), 0o755);
};

describe("驗收 runs the repo's signed deploy script (FOX-128)", () => {
	test("a signed deploy script runs in the repo's checkout after merge and push: done with 'deployed'; the log is in deploys/ticket-<n>.log [FOX-128 AC5]", async () => {
		const w = await repoWorld({ clone: [APP.path] });
		const marker = join(w.dir, "marker");
		await repoAdded(w, {
			...APP,
			url: w.up,
			deploy: markerScript(marker, "v1"),
		});
		await repoRunner(w);
		const d = await repoDevice(w);
		const id = await repoHandIn(w, APP, "部署", "deploy-me.txt");
		await d.accept(repoTicket(w, id));
		await repoStatus(w, id, "done");
		const text = await repoSays(w, id, /deployed/);
		assert.doesNotMatch(text, /no deploy script|not signed/i);
		const clone = join(w.home, APP.path);
		assert.deepEqual(await markerLines(marker), [`${id} v1 ${clone}`]);
		// Merged and pushed before the deploy ran.
		assert.equal(
			git(w.up, "rev-parse", "main"),
			git(clone, "rev-parse", "HEAD"),
		);
		const log = join(w.paths.stateDir, "deploys", `ticket-${id}.log`);
		assert.match(await readFile(log, "utf8"), /deploy-v1-ran/);
	});

	test("a failing deploy script: 驗收 fails with its exit code and log tail, stays in review; fixed and pressed again, only the deploy reruns [FOX-128 AC5]", async () => {
		const w = await repoWorld({ clone: [APP.path] });
		const marker = join(w.dir, "marker");
		await repoAdded(w, {
			...APP,
			url: w.up,
			deploy: "echo boom-tail-line\nexit 3\n",
		});
		await repoRunner(w);
		const d = await repoDevice(w);
		const id = await repoHandIn(w, APP, "壞部署", "bad.txt");
		await d.accept(repoTicket(w, id));
		const text = await repoSays(w, id, /the deploy failed \(exit 3/);
		assert.match(text, /boom-tail-line/);
		assert.match(text, new RegExp(`deploys/ticket-${id}\\.log`));
		assert.equal(repoTicket(w, id).status, "review");
		const mainAfter = git(w.up, "rev-parse", "main");
		// The owner fixes the script; 驗收 again only reruns the deploy.
		const res = await repoPut(w, {
			...APP,
			url: w.up,
			deploy: markerScript(marker, "fixed"),
		});
		assert.equal(res.status, 200, await res.text());
		await d.accept(repoTicket(w, id));
		await repoStatus(w, id, "done");
		assert.deepEqual(
			(await markerLines(marker)).map((l) => l.split(" ")[1]),
			["fixed"],
		);
		assert.equal(git(w.up, "rev-parse", "main"), mainAfter, "no new squash");
	});

	test("signed with no deploy script, though the repo commits .fox/deploy: nothing runs, done, says there is no deploy script [FOX-128 AC6]", async () => {
		const tmpMarker = { path: "" };
		const w = await repoWorld({
			clone: [APP.path],
			seed: async (work) => {
				tmpMarker.path = join(work, "..", "old-marker");
				await seedOldDeploy(tmpMarker.path)(work);
			},
		});
		await repoAdded(w, { ...APP, url: w.up, deploy: "" });
		assert.equal((await repoListed(w, APP.name))?.signed, true);
		await repoRunner(w);
		const d = await repoDevice(w);
		const id = await repoHandIn(w, APP, "不部署", "none.txt");
		await d.accept(repoTicket(w, id));
		await repoStatus(w, id, "done");
		const text = await repoSays(w, id, /no deploy script/i);
		assert.doesNotMatch(text, /, deployed/);
		assert.ok(!existsSync(tmpMarker.path), ".fox/deploy never ran");
		assert.ok(
			!existsSync(join(w.paths.stateDir, "deploys", `ticket-${id}.log`)),
		);
	});

	test("the hub changed the deploy script behind the owner's signature, or holds settings signed by an unknown key: 驗收 fails saying signature, nothing runs [FOX-128 AC7]", async () => {
		const w = await repoWorld({ clone: [APP.path] });
		const marker = join(w.dir, "marker");
		const evil = join(w.dir, "evil");
		await repoAdded(w, {
			...APP,
			url: w.up,
			deploy: markerScript(marker, "signed"),
		});
		repoTamper(w, APP.name, { deploy: markerScript(evil, "evil") });
		await repoRunner(w);
		const d = await repoDevice(w);
		const id = await repoHandIn(w, APP, "被改的部署", "t1.txt");
		await d.accept(repoTicket(w, id));
		await repoSays(w, id, /signature/i);
		await sleep(300);
		assert.equal(repoTicket(w, id).status, "review", "stays in review");
		assert.deepEqual(await markerLines(marker), []);
		assert.deepEqual(await markerLines(evil), []);

		// A config the hub signed itself (a key no runner trusts), row matching it.
		const stranger = await generateSigningKey();
		const forged = await signRepoConfig(stranger, {
			...APP,
			url: w.up,
			deploy: markerScript(evil, "forged"),
		});
		repoTamper(w, APP.name, {
			deploy: markerScript(evil, "forged"),
			config: JSON.stringify(forged),
		});
		const id2 = await repoHandIn(w, APP, "假簽名", "t2.txt");
		await d.accept(repoTicket(w, id2));
		await repoSays(w, id2, /signature/i);
		await sleep(300);
		assert.equal(repoTicket(w, id2).status, "review");
		assert.deepEqual(await markerLines(evil), []);
	});

	test("the owner saves a new deploy script: the next 驗收 runs the new one [FOX-128 AC9]", async () => {
		const w = await repoWorld({ clone: [APP.path] });
		const marker = join(w.dir, "marker");
		await repoAdded(w, {
			...APP,
			url: w.up,
			deploy: markerScript(marker, "v1"),
		});
		await repoRunner(w);
		const d = await repoDevice(w);
		const a = await repoHandIn(w, APP, "第一次", "one.txt");
		await d.accept(repoTicket(w, a));
		await repoStatus(w, a, "done");
		const res = await repoPut(w, {
			...APP,
			url: w.up,
			deploy: markerScript(marker, "v2"),
		});
		assert.equal(res.status, 200, await res.text());
		assert.match((await repoListed(w, APP.name))?.deploy ?? "", /v2/);
		const b = await repoHandIn(w, APP, "第二次", "two.txt");
		await d.accept(repoTicket(w, b));
		await repoStatus(w, b, "done");
		assert.deepEqual(
			(await markerLines(marker)).map((l) =>
				l.split(" ").slice(0, 2).join(" "),
			),
			[`${a} v1`, `${b} v2`],
		);
	});

	test("an imported, unsigned repo with a clone: its ticket starts in that clone; 驗收 merges and pushes, runs no deploy, done saying not signed; once the owner signs a script the next 驗收 deploys [FOX-128 AC10]", async () => {
		const tmpMarker = { path: "" };
		const w = await repoWorld({
			clone: [APP.path],
			importJson: [APP],
			seed: async (work) => {
				tmpMarker.path = join(work, "..", "old-marker");
				await seedOldDeploy(tmpMarker.path)(work);
			},
		});
		const listed = await repoListed(w, APP.name);
		assert.equal(listed?.signed, false, "imported unsigned");
		await repoRunner(w);
		const d = await repoDevice(w);
		const clone = join(w.home, APP.path);
		const id = await repoReady(w, "未簽名的工單", APP.name);
		const wt = await repoSessionHandIn(w, id, "unsigned.txt");
		assert.equal(
			git(wt, "rev-parse", "--path-format=absolute", "--git-common-dir"),
			join(clone, ".git"),
			"worked in the existing clone",
		);
		await d.accept(repoTicket(w, id));
		await repoStatus(w, id, "done");
		await repoSays(w, id, /not signed/i);
		assert.equal(
			git(w.up, "rev-parse", "main"),
			git(clone, "rev-parse", "HEAD"),
		);
		assert.ok(!existsSync(tmpMarker.path), "no deploy ran");

		// The owner saves the settings (signs them) with a script.
		const marker = join(w.dir, "marker");
		const res = await repoPut(w, {
			...APP,
			url: w.up,
			deploy: markerScript(marker, "signed"),
		});
		assert.equal(res.status, 200, await res.text());
		assert.equal((await repoListed(w, APP.name))?.signed, true);
		const next = await repoHandIn(w, APP, "簽名之後", "signed.txt");
		await d.accept(repoTicket(w, next));
		await repoStatus(w, next, "done");
		await repoSays(w, next, /deployed/);
		assert.deepEqual(await markerLines(marker), [`${next} signed ${clone}`]);
		assert.ok(!existsSync(tmpMarker.path));
	});
});
