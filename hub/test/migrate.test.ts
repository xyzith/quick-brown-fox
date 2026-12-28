import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
	type HubMigration,
	MigrationError,
	migrateHub,
} from "../src/migrate.ts";

function db() {
	const d = new DatabaseSync(":memory:");
	d.exec("CREATE TABLE t (v TEXT)");
	return d;
}
const insert = (id: string, v = id): HubMigration => ({
	id,
	run: (d) => void d.prepare("INSERT INTO t VALUES (?)").run(v),
});
const values = (d: DatabaseSync) =>
	d
		.prepare("SELECT v FROM t ORDER BY rowid")
		.all()
		.map((r) => r.v);
const records = (d: DatabaseSync) =>
	d.prepare("SELECT id, at FROM migrations ORDER BY rowid").all();

test("runs pending migrations in order, each recorded, after one snapshot", () => {
	const d = db();
	const snaps: string[] = [];
	const ran = migrateHub(d, [insert("0001-a"), insert("0002-b")], {
		snapshot: (first) => snaps.push(first),
		now: () => "2026-01-01T00:00:00.000Z",
	});
	assert.deepEqual(ran, ["0001-a", "0002-b"]);
	assert.deepEqual(snaps, ["0001-a"], "one snapshot, named by the first");
	assert.deepEqual(values(d), ["0001-a", "0002-b"]);
	assert.deepEqual(
		records(d).map((r) => ({ ...r })),
		[
			{ id: "0001-a", at: "2026-01-01T00:00:00.000Z" },
			{ id: "0002-b", at: "2026-01-01T00:00:00.000Z" },
		],
	);
});

test("recorded migrations do not run again; nothing pending: no snapshot", () => {
	const d = db();
	migrateHub(d, [insert("0001-a")], { snapshot: () => {} });
	let snaps = 0;
	const ran = migrateHub(d, [insert("0001-a"), insert("0002-b")], {
		snapshot: () => snaps++,
	});
	assert.deepEqual(ran, ["0002-b"]);
	assert.equal(snaps, 1);
	assert.deepEqual(
		migrateHub(d, [insert("0001-a"), insert("0002-b")], {
			snapshot: () => snaps++,
		}),
		[],
	);
	assert.equal(snaps, 1);
	assert.deepEqual(values(d), ["0001-a", "0002-b"]);
});

test("a migration that throws is rolled back, unrecorded, and stops the rest", () => {
	const d = db();
	const bad: HubMigration = {
		id: "0002-bad",
		run: (x) => {
			x.prepare("INSERT INTO t VALUES ('half')").run();
			throw new Error("boom");
		},
	};
	assert.throws(
		() =>
			migrateHub(d, [insert("0001-a"), bad, insert("0003-c")], {
				snapshot: () => {},
			}),
		(e) =>
			e instanceof MigrationError &&
			e.id === "0002-bad" &&
			/migration 0002-bad failed: boom/.test(e.message),
	);
	assert.deepEqual(values(d), ["0001-a"]);
	assert.deepEqual(
		records(d).map((r) => r.id),
		["0001-a"],
	);
});

test("a failing snapshot runs nothing", () => {
	const d = db();
	assert.throws(
		() =>
			migrateHub(d, [insert("0001-a")], {
				snapshot: () => {
					throw new Error("no disk");
				},
			}),
		/no disk/,
	);
	assert.deepEqual(values(d), []);
});

test("an async run is refused and rolled back", () => {
	const d = db();
	const bad = {
		id: "0001-async",
		run: async (x: DatabaseSync) => {
			x.prepare("INSERT INTO t VALUES ('early')").run();
		},
	} as unknown as HubMigration;
	assert.throws(
		() => migrateHub(d, [bad], { snapshot: () => {} }),
		/migration 0001-async failed: .*synchronous/,
	);
	assert.deepEqual(values(d), []);
	assert.deepEqual(records(d), []);
});
