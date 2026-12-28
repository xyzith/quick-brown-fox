/**
 * FOX-76 end to end, the hub half: one-time hub migrations. Each test starts
 * a real hub process (`startHub` from hub/src/main.ts, run by a fixture
 * script with its own migration list) on a temp HOME and hub.db, waits for
 * its listening line (or its exit), stops it and reads hub.db, the
 * `migrations` table and the backup directory. The real HOME is never
 * touched.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { OWNER, TEAM } from "./fixtures/access.ts";
import { assertAt, localDate, snapshots } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MAIN = pathToFileURL(join(ROOT, "hub/src/main.ts")).href;

/**
 * The fixture hub: startHub with the migration set named by MIG_SET. Each
 * migration writes a row into `mark` (made by the first one) and appends
 * its id to MIG_COUNT, so a test sees what ran, in which order and how
 * often. Plain JS: only main.ts needs the tsx loader.
 */
const SCRIPT = `
import { appendFileSync } from "node:fs";
import { startHub } from ${JSON.stringify(MAIN)};

const count = (id) => appendFileSync(process.env.MIG_COUNT, id + "\\n");
const mark = (db, id) => {
	db.exec("CREATE TABLE IF NOT EXISTS mark (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL)");
	db.prepare("INSERT INTO mark (id) VALUES (?)").run(id);
};
const ok = (id) => ({ id, run(db) { count(id); mark(db, id); } });
const SETS = {
	none: [],
	one: [ok("0001-add-mark")],
	two: [ok("0001-add-mark"), ok("0002-second-mark")],
	boom: [
		ok("0001-add-mark"),
		{
			id: "0002-boom",
			run(db) {
				count("0002-boom");
				mark(db, "0002-boom");
				db.exec("CREATE TABLE boom_side (x TEXT)");
				throw new Error("bad data in row 7");
			},
		},
	],
};
const set = SETS[process.env.MIG_SET];
if (!set) throw new Error("unknown MIG_SET " + process.env.MIG_SET);
await startHub(set);
`;

let tmp: string;
let script: string;
let n = 0;

interface HubHome {
	home: string;
	db: string;
	count: string;
	backup: string;
}

async function hubHome(): Promise<HubHome> {
	const home = join(tmp, `h${++n}`);
	const state = join(home, ".local/state/fox");
	await mkdir(state, { recursive: true });
	return {
		home,
		db: join(state, "hub.db"),
		count: join(home, "count.txt"),
		backup: join(state, "backup"),
	};
}

interface HubRun {
	/** It logged `fox listening on http://…`. */
	listened: boolean;
	/** Exit code; null when the test stopped it after it listened. */
	code: number | null;
	out: string;
}

/**
 * Starts the fixture hub with migration set `set` on `h`; resolves once it
 * listens (then stops it) or exits on its own.
 */
function startFixtureHub(h: HubHome, set: string): Promise<HubRun> {
	const { FOX_DB: _, FOX_REPOS: __, ...env } = process.env;
	return new Promise((resolve, reject) => {
		const p = spawn(process.execPath, ["--import", "tsx", script], {
			cwd: join(ROOT, "hub"),
			env: {
				...env,
				HOME: h.home,
				FOX_DB: h.db,
				FOX_REPOS: join(h.home, "missing-repos.json"),
				OWNER_EMAILS: OWNER,
				ACCESS_TEAM_DOMAIN: TEAM,
				ACCESS_AUD_HUB: "aud-hub",
				ACCESS_AUD_ADMIN: "aud-admin",
				HOST: "127.0.0.1",
				PORT: "0",
				MIG_SET: set,
				MIG_COUNT: h.count,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let listened = false;
		const timer = setTimeout(() => {
			p.kill("SIGKILL");
			reject(new Error(`hub neither listened nor exited:\n${out}`));
		}, 60_000);
		const seen = (d: Buffer) => {
			out += d;
			if (!listened && /fox listening on http:\/\//.test(out)) {
				listened = true;
				p.kill("SIGTERM");
			}
		};
		p.stdout.on("data", seen);
		p.stderr.on("data", seen);
		p.on("error", reject);
		p.on("close", (code) => {
			clearTimeout(timer);
			resolve({ listened, code: listened ? null : code, out });
		});
	});
}

const runs = (h: HubHome) =>
	readFile(h.count, "utf8")
		.then((s) => s.split("\n").filter(Boolean))
		.catch(() => [] as string[]);

/** hub.db's `migrations` rows (in insert order) and `mark` rows, if any. */
function readDb(file: string) {
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		const has = (t: string) =>
			db
				.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
				.get(t) !== undefined;
		const migrations = has("migrations")
			? (db.prepare("SELECT id, at FROM migrations ORDER BY rowid").all() as {
					id: string;
					at: string;
				}[])
			: undefined;
		const marks = has("mark")
			? (
					db.prepare("SELECT id FROM mark ORDER BY seq").all() as {
						id: string;
					}[]
				).map((r) => r.id)
			: undefined;
		return { migrations, marks, boomSide: has("boom_side") };
	} finally {
		db.close();
	}
}

describe("hub one-time migrations (FOX-76)", () => {
	before(async () => {
		tmp = await mkdtemp(join(tmpdir(), "fox-migrations-"));
		script = join(tmp, "fixture-hub.mjs");
		await writeFile(script, SCRIPT);
	});
	after(async () => {
		await rm(tmp, { recursive: true, force: true });
	});

	test("a migration hub.db has no record of runs once at start: the migrations table has its id and an ISO time, and its change is in the data [FOX-76 AC1]", async () => {
		const h = await hubHome();
		const from = Date.now();
		const r = await startFixtureHub(h, "one");
		assert.ok(r.listened, `the hub started:\n${r.out}`);
		assert.deepEqual(await runs(h), ["0001-add-mark"], "ran once");
		const { migrations, marks } = readDb(h.db);
		assert.deepEqual(
			migrations?.map((m) => m.id),
			["0001-add-mark"],
		);
		assertAt(migrations?.[0]?.at ?? "", from);
		assert.deepEqual(marks, ["0001-add-mark"], "its change is in hub.db");
	});

	test("a recorded migration does not run when the hub starts again, and the data stays as it was [FOX-76 AC2]", async () => {
		const h = await hubHome();
		const first = await startFixtureHub(h, "one");
		assert.ok(first.listened, first.out);
		const before = readDb(h.db);
		assert.deepEqual(
			before.migrations?.map((m) => m.id),
			["0001-add-mark"],
		);

		const again = await startFixtureHub(h, "one");
		assert.ok(again.listened, `the hub started again:\n${again.out}`);
		assert.deepEqual(await runs(h), ["0001-add-mark"], "not run a second time");
		const now = readDb(h.db);
		assert.deepEqual(now.migrations, before.migrations, "same record");
		assert.deepEqual(now.marks, ["0001-add-mark"], "data unchanged");
	});

	test("two migrations not run yet run in list order, and their records are in that order [FOX-76 AC3]", async () => {
		const h = await hubHome();
		const from = Date.now();
		const r = await startFixtureHub(h, "two");
		assert.ok(r.listened, r.out);
		assert.deepEqual(await runs(h), ["0001-add-mark", "0002-second-mark"]);
		const { migrations, marks } = readDb(h.db);
		assert.deepEqual(
			migrations?.map((m) => m.id),
			["0001-add-mark", "0002-second-mark"],
		);
		for (const m of migrations ?? []) assertAt(m.at, from);
		assert.ok(
			Date.parse(migrations?.[0]?.at ?? "") <=
				Date.parse(migrations?.[1]?.at ?? ""),
			"the first record is not later than the second",
		);
		assert.deepEqual(marks, ["0001-add-mark", "0002-second-mark"]);
	});

	test("a migration that throws: its changes are rolled back, it has no record, the hub exits non-zero without listening and logs the migration id and the error [FOX-76 AC4]", async () => {
		const h = await hubHome();
		const r = await startFixtureHub(h, "boom");
		assert.equal(r.listened, false, `the hub must not listen:\n${r.out}`);
		assert.notEqual(r.code, 0, "non-zero exit");
		assert.ok(r.code !== null, "it exited by itself");
		assert.match(r.out, /0002-boom/, "the log names the migration");
		assert.match(r.out, /bad data in row 7/, "the log has the error");
		assert.deepEqual(await runs(h), ["0001-add-mark", "0002-boom"]);
		const { migrations, marks, boomSide } = readDb(h.db);
		assert.deepEqual(
			migrations?.map((m) => m.id),
			["0001-add-mark"],
			"only the migration that succeeded is recorded",
		);
		assert.deepEqual(marks, ["0001-add-mark"], "the failed one's row is gone");
		assert.equal(boomSide, false, "the failed one's table is gone");
	});

	test("with a pending migration the hub leaves a hub.db snapshot in the backup directory before running it; with none pending it leaves none [FOX-76 AC5]", async () => {
		const h = await hubHome();
		// A hub that ran before, with nothing pending: no snapshot.
		const plain = await startFixtureHub(h, "none");
		assert.ok(plain.listened, plain.out);
		assert.deepEqual(
			await readdir(h.backup).catch(() => []),
			[],
			"no snapshot without migrations",
		);

		const r = await startFixtureHub(h, "one");
		assert.ok(r.listened, r.out);
		// Kept apart from the daily snapshots (a later run that day cannot replace it).
		const today = `hub-${localDate()}-before-0001-add-mark.db`;
		assert.deepEqual(await readdir(h.backup), [today]);
		assert.deepEqual(await snapshots(h.backup), [], "not a daily snapshot");
		const snap = readDb(join(h.backup, today));
		assert.equal(snap.marks, undefined, "the snapshot is from before it ran");
		assert.ok(
			!(snap.migrations ?? []).some((m) => m.id === "0001-add-mark"),
			"the snapshot has no record of it",
		);
		assert.deepEqual(readDb(h.db).marks, ["0001-add-mark"]);

		// Nothing pending any more: no new snapshot.
		await rm(h.backup, { recursive: true, force: true });
		const again = await startFixtureHub(h, "one");
		assert.ok(again.listened, again.out);
		assert.deepEqual(
			await readdir(h.backup).catch(() => []),
			[],
			"no snapshot when nothing is pending",
		);
	});
});
