/**
 * FOX-281: the owner's hub.db and runner state, on which every one-time
 * migration has run, one the code may no longer have included. The real hub
 * and runner processes start on them: everything is still there and no
 * migration runs again.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import {
	generateSigningKey,
	type SessionInfo,
	type SigningKey,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import { HUB_MIGRATIONS } from "../../hub/src/migrations.ts";
import { RepoStore } from "../../hub/src/repos.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { DeviceClient } from "../src/devtools/device.ts";
import { RUNNER_MIGRATIONS } from "../src/migrations.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import {
	type AccessStandIn,
	accessStandIn,
	listeningPort,
} from "./fixtures/public.ts";
import { fakeClaudeBin, type Started, startIn } from "./fixtures/rename.ts";
import { signedRepo } from "./fixtures/repos.ts";
import { gitRepo, waitFor, withSync } from "./fixtures/util.ts";

const PRIVATE = { recursive: true, mode: 0o700 } as const;
const AT = "2026-12-01T00:00:00.000Z";

/** The migrations shipped by FOX-281, plus any added since: all have run. */
const records = (shipped: string[], now: readonly { id: string }[]) =>
	[...new Set([...shipped, ...now.map((m) => m.id)])]
		.sort()
		.map((id) => ({ id, at: AT }));
const HUB_DONE = records(
	[
		"0001-ticket-images",
		"0002-runner-ids",
		"0003-planner-context",
		"0004-repos-json",
		"0005-agents",
		"0006-concept-archived",
		"0007-concept-goals",
		"0008-agent-autostart",
		"0009-concept-refs",
	],
	HUB_MIGRATIONS,
);
const RUNNER_DONE = records(["0001-agents", "0002-rename"], RUNNER_MIGRATIONS);

let tmp: string;
let access: AccessStandIn;
const running: Started[] = [];
before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "public-upgrade-"));
	access = await accessStandIn();
});
after(async () => {
	for (const s of running.reverse()) await s.stop();
	access.close();
	await rm(tmp, { recursive: true, force: true });
});

const json = (v: unknown) => `${JSON.stringify(v, null, 1)}\n`;

/** hub.db as the hub left it: a repo, a draft and a ready ticket, one runner. */
async function seedHub(db: string, key: SigningKey, runnerPub: string) {
	const repos = new RepoStore(db);
	const repo = withSync(gitRepo(join(tmp, "home/work/demo")));
	const { config } = await signedRepo(key, {
		name: "demo",
		path: "work/demo",
		url: `${repo}.sync.git`,
		deploy: "exit 0\n",
	});
	repos.add(config);
	const tickets = new TicketStore(db, undefined, repos);
	const [, ready] = ["A draft", "A ready ticket"].map(
		(title) =>
			tickets.create(
				{ title, repo: "demo", story: "s", acceptance: ["works"] },
				"user",
			).id,
	);
	tickets.setStatusByUser(
		ready,
		"ready",
		undefined,
		await signAuthorization(key, tickets.get(ready) as Ticket),
	);
	const runners = new RunnerStore(db);
	runners.add(runnerPub, "Nova", "nova");
	for (const s of [runners, tickets, repos]) s.close();
	const raw = new DatabaseSync(db);
	raw.exec(
		"CREATE TABLE IF NOT EXISTS migrations (id TEXT PRIMARY KEY, at TEXT NOT NULL)",
	);
	const ins = raw.prepare("INSERT INTO migrations (id, at) VALUES (?, ?)");
	for (const m of HUB_DONE) ins.run(m.id, m.at);
	raw.close();
	return repo;
}

/** The runner's state: agents, no auto-start, a finished session, its migrations. */
async function seedState(dir: string, cwd: string) {
	const id = crypto.randomUUID();
	const session = join(dir, "sessions", id);
	await mkdir(session, PRIVATE);
	const files: Record<string, string> = {
		"settings.json": json({ autoStart: false }),
		"agents.json": json([{ id: "claude", kind: "claude" }]),
		"migrations.json": json(RUNNER_DONE),
		[`sessions/${id}/meta.json`]: json({
			id,
			cwd,
			createdAt: new Date().toISOString(),
			title: "A session from before",
		}),
		[`sessions/${id}/out.jsonl`]: `${JSON.stringify({ type: "result", subtype: "success", result: "done" })}\n`,
	};
	for (const [f, text] of Object.entries(files))
		await writeFile(join(dir, f), text, { mode: 0o600 });
	return id;
}

const get = async <T>(path: string): Promise<T> => {
	const r = await fetch(`${access.url}/admin/api/${path}`);
	assert.equal(r.status, 200, path);
	return (await r.json()) as T;
};

test("a hub.db and a runner state on which every migration has run, those the code no longer has included: tickets, repo list, runner pairing and session are all there, and no migration runs [FOX-281 AC4]", async () => {
	const home = join(tmp, "home");
	const hubState = join(home, ".local/state/fox");
	const state = join(home, ".local/state/fox-runner");
	const config = join(home, ".config/fox-runner");
	for (const d of [hubState, state, config]) await mkdir(d, PRIVATE);
	const key = await generateSigningKey();
	const { pub } = await loadOrCreateRunnerKey(config);
	const db = join(hubState, "hub.db");
	const repo = await seedHub(db, key, pub);
	const session = await seedState(state, repo);
	await writeFile(
		join(config, "devices.json"),
		json([{ kid: key.kid, pub: key.pub, name: "phone", pairedAt: AT }]),
		{ mode: 0o600 },
	);
	await writeFile(
		join(config, "env"),
		[
			...access.runnerEnv,
			`CLAUDE_BIN=${await fakeClaudeBin(join(home, "bin/claude"))}`,
			"",
		].join("\n"),
		{ mode: 0o600 },
	);

	const hub = await startIn(
		home,
		"hub/src/server.ts",
		[],
		{ ...access.hubEnv, HOST: "127.0.0.1", PORT: "0" },
		(out) => listeningPort(out) !== undefined,
	);
	running.push(hub);
	assert.equal(hub.exit, undefined, `the hub runs:\n${hub.out()}`);
	access.hubPort = listeningPort(hub.out()) as number;
	const runner = await startIn(home, "runner/src/main.ts", ["serve"], {}, () =>
		existsSync(join(state, "control.sock")),
	);
	running.push(runner);
	assert.equal(runner.exit, undefined, `the runner runs:\n${runner.out()}`);

	const paired = await waitFor(async () => {
		const { paired } = await get<{
			paired: { id: string; pub: string; name: string; online: boolean }[];
		}>("runners");
		return paired[0]?.online && paired;
	}, "the approved runner is online").catch((e: Error) => {
		throw new Error(`${e.message}\n${hub.out()}\n${runner.out()}`);
	});
	assert.deepEqual(
		paired.map((r) => [r.id, r.name, r.pub]),
		[["nova", "Nova", pub]],
	);
	const { tickets } = await get<{ tickets: Ticket[] }>("tickets");
	assert.deepEqual(
		tickets
			.map((t) => [t.title, t.repo, t.status])
			.sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
		[
			["A draft", "demo", "draft"],
			["A ready ticket", "demo", "ready"],
		],
	);
	const { repos } = await get<{ repos: Record<string, unknown>[] }>("repos");
	assert.deepEqual(
		repos.map((r) => [r.name, r.path, r.deploy, r.signed]),
		[["demo", "work/demo", "exit 0\n", true]],
	);
	const device = await DeviceClient.connect(
		`${access.url.replace("http", "ws")}/admin/ws`,
		{},
		key,
		[{ id: "nova", pub }],
	);
	try {
		await waitFor(() => device.isOnline("nova"), "the device sees the runner");
		const { sessions } = await device.request<
			{ sessions: SessionInfo[] },
			"session.list"
		>("session.list", {});
		assert.deepEqual(
			sessions.map((s) => [s.sessionId, s.title, s.cwd]),
			[[session, "A session from before", repo]],
		);
	} finally {
		device.close();
	}

	await runner.stop();
	await hub.stop();
	const raw = new DatabaseSync(db, { readOnly: true });
	const rows = raw.prepare("SELECT id, at FROM migrations ORDER BY id").all();
	raw.close();
	assert.deepEqual(
		rows.map((r) => ({ ...r })),
		HUB_DONE,
	);
	assert.equal(
		await readFile(join(state, "migrations.json"), "utf8"),
		json(RUNNER_DONE),
	);
	assert.ok(!existsSync(join(hubState, "backup")), "no snapshot was made");
	for (const s of [hub, runner])
		assert.doesNotMatch(s.out(), /migration \S+ (done|failed)/);
});
