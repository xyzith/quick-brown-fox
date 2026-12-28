/**
 * FOX-108 end to end: each runner deletes sessions archived longer ago than
 * its own retention days (a runner setting, default 30, 0 = never), at
 * start, every `cleanupIntervalMs` and at once when signed
 * `runner.retention {days}` changes it. A top-level session goes with all
 * its workers; their worktree dirs are force-removed, their branches kept.
 *
 * Each test has its own hub and runner(s) (own state dirs) with the fake
 * claude; sessions are written to the sessions dir directly (meta.json and
 * an out.jsonl whose mtime is the last activity), as sessions that ran
 * before. A DeviceClient sends the commands.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	rm,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ack,
	generateSigningKey,
	type RunnerId,
	type SessionInfo,
	type SigningKey,
} from "@fox/shared";
import { RunnerStore } from "../../hub/src/runners.ts";
import { DeviceClient } from "../src/devtools/device.ts";
import type { RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import { startHub } from "./fixtures/hub.ts";
import { git, gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const DAY = 86_400_000;

let tmp: string;
let deviceKey: SigningKey;
let n = 0;

interface Live {
	runner: Runner;
	paths: RunnerPaths;
	logs: string[];
}
interface CleanWorld {
	dir: string;
	repo: string;
	base: string;
	store: RunnerStore;
	live: Partial<Record<RunnerId, Live>>;
	device?: DeviceClient;
	close(): Promise<void>;
}
let world: CleanWorld | undefined;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-archive-cleanup-"));
	deviceKey = await generateSigningKey();
});
afterEach(async () => {
	await world?.close();
	world = undefined;
});
after(async () => {
	if (tmp && !process.env.FOX_KEEP)
		await rm(tmp, { recursive: true, force: true });
});

/** A hub (its own hub.db) and a temp git repo; runners come with `bring`. */
async function cleanWorld(): Promise<CleanWorld> {
	const dir = join(tmp, `w${++n}`);
	await mkdir(dir, { recursive: true });
	const repo = gitRepo(join(dir, "repo"));
	const store = new RunnerStore(join(dir, "hub.db"));
	const hub = await startHub({ runners: store, log: () => {} });
	const w: CleanWorld = {
		dir,
		repo,
		base: hub.base,
		store,
		live: {},
		close: async () => {
			w.device?.close();
			for (const l of Object.values(w.live)) await l?.runner.stop();
			hub.made.close();
			hub.server.close();
		},
	};
	world = w;
	return w;
}

/** Runner `id`'s dirs, paired at the hub, the test device in its devices.json. */
async function runnerDirs(w: CleanWorld, id: RunnerId): Promise<RunnerPaths> {
	const paths = {
		configDir: join(w.dir, `${id}-config`),
		stateDir: join(w.dir, id),
	};
	if (existsSync(paths.configDir)) return paths;
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(join(paths.stateDir, "sessions"), {
		recursive: true,
		mode: 0o700,
	});
	await writeFile(
		join(paths.configDir, "devices.json"),
		JSON.stringify([
			{ kid: deviceKey.kid, pub: deviceKey.pub, name: "cli", pairedAt: "x" },
		]),
		{ mode: 0o600 },
	);
	w.store.add(
		(await loadOrCreateRunnerKey(paths.configDir)).pub,
		id === "nova" ? "NOVA" : id,
		id,
	);
	return paths;
}

/** Starts runner `id` (FOX-108's option `cleanupIntervalMs` when given). */
async function bring(
	w: CleanWorld,
	id: RunnerId,
	o: { cleanupIntervalMs?: number } = {},
): Promise<Live> {
	const paths = await runnerDirs(w, id);
	const logs: string[] = [];
	const runner = new Runner({
		paths,
		hubUrl: `${w.base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "runner.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m: string) => {
			logs.push(m);
			if (process.env.FOX_E2E_LOG) console.error(`[${id}] ${m}`);
		},
		selfCheckIntervalMs: 60_000,
		...o,
	} as ConstructorParameters<typeof Runner>[0]);
	await runner.start();
	const l = { runner, paths, logs };
	w.live[id] = l;
	return l;
}

/** The owner's device with every started runner pinned, once it sees them online. */
async function deviceOf(w: CleanWorld): Promise<DeviceClient> {
	const pins = [];
	for (const [id, l] of Object.entries(w.live))
		if (l)
			pins.push({
				id,
				pub: (await loadOrCreateRunnerKey(l.paths.configDir)).pub,
			});
	const d = await DeviceClient.connect(
		`${w.base}/admin/ws`,
		await ownerHeaders(),
		deviceKey,
		pins,
	);
	w.device = d;
	for (const { id } of pins)
		await waitFor(() => d.isOnline(id), `device sees ${id} online`);
	return d;
}

/** Signed `runner.retention {days}` (FOX-108) to runner `id`; the type is new, hence the cast. */
const retention = (d: DeviceClient, days: number, id: RunnerId = "nova") =>
	(
		d.command as unknown as (
			type: string,
			body: unknown,
			timeoutMs?: number,
			to?: RunnerId,
		) => Promise<Ack>
	).call(d, "runner.retention", { days }, 10_000, id);

/** Sends `runner.retention` and checks its ack says the new days. */
async function setDays(d: DeviceClient, days: number, id: RunnerId = "nova") {
	const a = await retention(d, days, id);
	assert.equal(a.ok, true, `runner.retention ${days} on ${id}: ${a.error}`);
	assert.deepEqual(a.result, { retentionDays: days });
}

interface WtMeta {
	repo: string;
	path: string;
	branch: string;
	base: string;
}

/**
 * A session written to `stateDir`'s sessions dir. `archivedDaysAgo` sets
 * archivedAt; its out.jsonl's mtime (last activity) is a minute before
 * that, or `activityDaysAgo` when given (also for one never archived).
 */
async function onDisk(
	stateDir: string,
	cwd: string,
	o: {
		archivedDaysAgo?: number;
		activityDaysAgo?: number;
		parent?: string;
		manager?: boolean;
		ticket?: number;
		worktree?: WtMeta;
		id?: string;
	} = {},
): Promise<string> {
	const id = o.id ?? randomUUID();
	const dir = join(stateDir, "sessions", id);
	await mkdir(dir, { recursive: true });
	const archivedAt =
		o.archivedDaysAgo === undefined
			? undefined
			: new Date(Date.now() - o.archivedDaysAgo * DAY);
	const last = new Date(
		o.activityDaysAgo !== undefined
			? Date.now() - o.activityDaysAgo * DAY
			: (archivedAt?.getTime() ?? Date.now()) - 60_000,
	);
	await writeFile(
		join(dir, "meta.json"),
		JSON.stringify({
			id,
			cwd,
			createdAt: new Date(last.getTime() - 3_600_000).toISOString(),
			title: `FOX-108 ${id.slice(0, 8)}`,
			...(o.parent && { parent: o.parent }),
			...(o.manager && { manager: { repoDir: cwd } }),
			...(o.ticket !== undefined && { ticket: o.ticket }),
			...(o.worktree && { worktree: o.worktree }),
			...(archivedAt && { archivedAt: archivedAt.toISOString() }),
		}),
	);
	const out = join(dir, "out.jsonl");
	await writeFile(out, `${JSON.stringify({ type: "result", result: "x" })}\n`);
	await utimes(out, last, last);
	return id;
}

/** A real worktree of `repo` on a new branch `fox/<id8>` under `stateDir/worktrees/<id>`. */
function worktreeFor(repo: string, stateDir: string, id: string): WtMeta {
	const path = join(stateDir, "worktrees", id);
	const branch = `fox/${id.slice(0, 8)}`;
	git(repo, "worktree", "add", "-q", "-b", branch, path, "main");
	return { repo, path, branch, base: "main" };
}

const sessionDir = (l: Live, id: string) =>
	join(l.paths.stateDir, "sessions", id);
const onDiskIds = async (l: Live) =>
	(await readdir(join(l.paths.stateDir, "sessions")).catch(() => [])).sort();
const gone = (l: Live, id: string) =>
	waitFor(() => !existsSync(sessionDir(l, id)), `${id} deleted`, 5000);
const listed = async (d: DeviceClient, id: RunnerId = "nova") =>
	(
		await d.request<{ sessions: SessionInfo[] }, "session.list">(
			"session.list",
			{},
			id,
		)
	).sessions.map((s) => s.sessionId);
/** The runner's log line naming every one of `parts`. */
const logLine = (l: Live, parts: string[]) =>
	l.logs.find((m) => parts.every((p) => m.includes(p)));
/** What the runner frame says runner `id`'s retention is (FOX-108's RunnerView.retentionDays). */
const reportedDays = (d: DeviceClient, id: RunnerId) =>
	(d.runner(id) as { retentionDays?: number } | undefined)?.retentionDays;

describe("archived sessions past the runner's retention days are deleted (FOX-108)", () => {
	test("an archived top-level session without a worktree, archived 40 days ago with retention 30: its dir is deleted, session.list no longer has it, and the runner logs a line naming it [FOX-108 AC1]", async () => {
		const w = await cleanWorld();
		const l = await bring(w, "nova");
		const d = await deviceOf(w);
		const old = await onDisk(l.paths.stateDir, w.repo, { archivedDaysAgo: 40 });
		assert.ok((await listed(d)).includes(old), "listed (archived) before");
		await setDays(d, 30);
		await gone(l, old);
		assert.ok(!(await listed(d)).includes(old), "session.list lacks it");
		assert.ok(
			logLine(l, [old]),
			`a log line names ${old}: ${JSON.stringify(l.logs.slice(-10))}`,
		);
	});

	test("an archived top-level session archived 10 days ago with retention 30 stays on disk and stays listed as archived; one archived 40 days ago next to it is deleted [FOX-108 AC2]", async () => {
		const w = await cleanWorld();
		const l = await bring(w, "nova");
		const d = await deviceOf(w);
		const keep = await onDisk(l.paths.stateDir, w.repo, {
			archivedDaysAgo: 10,
		});
		const old = await onDisk(l.paths.stateDir, w.repo, { archivedDaysAgo: 40 });
		await setDays(d, 30);
		await gone(l, old);
		assert.ok(existsSync(sessionDir(l, keep)), "within retention: kept");
		const s = (
			await d.request<{ sessions: SessionInfo[] }, "session.list">(
				"session.list",
				{},
				"nova",
			)
		).sessions.find((x) => x.sessionId === keep);
		assert.equal(s?.archived, true, "still listed as archived");
	});

	test("a session archived 40 days ago but active after that (no longer archived) is kept, while an expired archived one is deleted [FOX-108 AC3]", async () => {
		const w = await cleanWorld();
		const l = await bring(w, "nova");
		const d = await deviceOf(w);
		const active = await onDisk(l.paths.stateDir, w.repo, {
			archivedDaysAgo: 40,
			activityDaysAgo: 39,
		});
		const old = await onDisk(l.paths.stateDir, w.repo, { archivedDaysAgo: 40 });
		await setDays(d, 30);
		await gone(l, old);
		assert.ok(existsSync(sessionDir(l, active)), "active after archive: kept");
		assert.ok((await listed(d)).includes(active));
	});

	test("a session never archived that ended 400 days ago is kept, while an expired archived one is deleted [FOX-108 AC4]", async () => {
		const w = await cleanWorld();
		const l = await bring(w, "nova");
		const d = await deviceOf(w);
		const ended = await onDisk(l.paths.stateDir, w.repo, {
			activityDaysAgo: 400,
		});
		const old = await onDisk(l.paths.stateDir, w.repo, { archivedDaysAgo: 40 });
		await setDays(d, 30);
		await gone(l, old);
		assert.ok(existsSync(sessionDir(l, ended)), "never archived: kept");
		assert.ok((await listed(d)).includes(ended));
	});

	test("an expired archived ticket session whose worktree has uncommitted changes and an unmerged commit: session dir and worktree dir are removed, its branch stays with the commit, and the log names the worktree path [FOX-108 AC5]", async () => {
		const w = await cleanWorld();
		const l = await bring(w, "nova");
		const d = await deviceOf(w);
		const id = randomUUID();
		const wt = worktreeFor(w.repo, l.paths.stateDir, id);
		await writeFile(join(wt.path, "done.txt"), "committed\n");
		git(wt.path, "add", "done.txt");
		git(wt.path, "commit", "-qm", "FOX-108 unmerged work");
		await writeFile(join(wt.path, "dirty.txt"), "not committed\n");
		await onDisk(l.paths.stateDir, w.repo, {
			id,
			ticket: 108,
			worktree: wt,
			archivedDaysAgo: 40,
		});
		await setDays(d, 30);
		await gone(l, id);
		await waitFor(() => !existsSync(wt.path), "worktree dir removed", 5000);
		assert.equal(
			git(w.repo, "branch", "--list", wt.branch).replace(/^[*+ ]+/, ""),
			wt.branch,
			"the branch is kept",
		);
		assert.equal(
			git(w.repo, "log", "--format=%s", `main..${wt.branch}`),
			"FOX-108 unmerged work",
			"with its unmerged commit",
		);
		assert.ok(
			logLine(l, [id, wt.path]),
			`a log line names ${id} and ${wt.path}: ${JSON.stringify(l.logs.slice(-10))}`,
		);
	});

	test("an expired archived manager goes with all three workers (archived with it, archived alone earlier, one with a worktree on disk), the worker's worktree dir removed [FOX-108 AC6]", async () => {
		const w = await cleanWorld();
		const l = await bring(w, "nova");
		const d = await deviceOf(w);
		const s = l.paths.stateDir;
		const m = await onDisk(s, w.repo, { manager: true, archivedDaysAgo: 40 });
		const withIt = await onDisk(s, w.repo, {
			parent: m,
			archivedDaysAgo: 40,
		});
		const earlier = await onDisk(s, w.repo, {
			parent: m,
			archivedDaysAgo: 90,
		});
		const wid = randomUUID();
		const wt = worktreeFor(w.repo, s, wid);
		await onDisk(s, w.repo, {
			id: wid,
			parent: m,
			worktree: wt,
			activityDaysAgo: 41,
		});
		await setDays(d, 30);
		for (const id of [m, withIt, earlier, wid]) await gone(l, id);
		await waitFor(
			() => !existsSync(wt.path),
			"worker's worktree removed",
			5000,
		);
		assert.deepEqual(await onDiskIds(l), [], "nothing left");
		const ls = await listed(d);
		for (const id of [m, withIt, earlier, wid])
			assert.ok(!ls.includes(id), `${id} not listed`);
		assert.ok(
			logLine(l, [m, withIt, earlier, wid, wt.path]),
			`one log line names all four and the worktree: ${JSON.stringify(l.logs.slice(-10))}`,
		);
	});

	test("a worker archived alone long ago stays while its manager is not archived or archived within retention; an expired top-level session is deleted meanwhile [FOX-108 AC7]", async () => {
		const w = await cleanWorld();
		const l = await bring(w, "nova");
		const d = await deviceOf(w);
		const s = l.paths.stateDir;
		const open = await onDisk(s, w.repo, {
			manager: true,
			activityDaysAgo: 100,
		});
		const w1 = await onDisk(s, w.repo, { parent: open, archivedDaysAgo: 200 });
		const recent = await onDisk(s, w.repo, {
			manager: true,
			archivedDaysAgo: 5,
		});
		const w2 = await onDisk(s, w.repo, {
			parent: recent,
			archivedDaysAgo: 200,
		});
		const old = await onDisk(s, w.repo, { archivedDaysAgo: 40 });
		await setDays(d, 30);
		await gone(l, old);
		for (const id of [open, w1, recent, w2])
			assert.ok(existsSync(sessionDir(l, id)), `${id} kept`);
	});

	test("with retention 0 nothing is deleted, however old its archive; the ack and the runner frame say 0 [FOX-108 AC8]", async () => {
		const w = await cleanWorld();
		const l = await bring(w, "nova", { cleanupIntervalMs: 200 });
		const d = await deviceOf(w);
		// Online comes before the runner's first status, which has the days.
		await waitFor(() => reportedDays(d, "nova") === 30, "default 30", 5000);
		await setDays(d, 0);
		await waitFor(() => reportedDays(d, "nova") === 0, "frame says 0", 5000);
		const s = l.paths.stateDir;
		const ancient = await onDisk(s, w.repo, { archivedDaysAgo: 3000 });
		const m = await onDisk(s, w.repo, { manager: true, archivedDaysAgo: 400 });
		const wk = await onDisk(s, w.repo, { parent: m, archivedDaysAgo: 400 });
		// Several cleanup intervals and one more change to 0.
		await sleep(1000);
		await setDays(d, 0);
		await sleep(500);
		assert.deepEqual(await onDiskIds(l), [ancient, m, wk].sort());
	});

	test("two runners with 10 and 30 days on the same ages (5, 15, 40 days archived): NOVA keeps only the 5-day one, the Rho keeps 5 and 15; each frame reports its own days [FOX-108 AC9]", async () => {
		const w = await cleanWorld();
		const nova = await bring(w, "nova");
		const rho = await bring(w, "rho");
		const d = await deviceOf(w);
		const ages = [5, 15, 40];
		const ids: Record<string, Record<number, string>> = { nova: {}, rho: {} };
		for (const [rid, l] of [
			["nova", nova],
			["rho", rho],
		] as const)
			for (const a of ages)
				ids[rid][a] = await onDisk(l.paths.stateDir, w.repo, {
					archivedDaysAgo: a,
				});
		await setDays(d, 10, "nova");
		await setDays(d, 30, "rho");
		await gone(nova, ids.nova[15]);
		await gone(nova, ids.nova[40]);
		await gone(rho, ids.rho[40]);
		assert.deepEqual(await onDiskIds(nova), [ids.nova[5]]);
		assert.deepEqual(await onDiskIds(rho), [ids.rho[5], ids.rho[15]].sort());
		await waitFor(
			() => reportedDays(d, "nova") === 10 && reportedDays(d, "rho") === 30,
			`frames say nova 10, rho 30 (got ${reportedDays(d, "nova")}, ${reportedDays(d, "rho")})`,
			5000,
		);
	});

	test("a runner started with an expired archived session on disk deletes it right after start; with a short cleanup interval one that expires later is deleted without a restart [FOX-108 AC11]", async () => {
		const w = await cleanWorld();
		const paths = await runnerDirs(w, "nova");
		const before = await onDisk(paths.stateDir, w.repo, {
			archivedDaysAgo: 40,
		});
		const keep = await onDisk(paths.stateDir, w.repo, {
			archivedDaysAgo: 10,
		});
		const l = await bring(w, "nova", { cleanupIntervalMs: 300 });
		await gone(l, before);
		assert.ok(existsSync(sessionDir(l, keep)), "within 30 days: kept");
		// No command, no restart: the periodic cleanup takes the next one.
		const later = await onDisk(l.paths.stateDir, w.repo, {
			archivedDaysAgo: 31,
		});
		await gone(l, later);
		assert.deepEqual(await onDiskIds(l), [keep]);
	});
});
