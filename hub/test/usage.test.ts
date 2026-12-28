import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { HUB_MIGRATIONS } from "../src/migrations.ts";
import { PlannerUsageStore } from "../src/usage.ts";

const tk = (n: number) => ({
	input: n,
	cacheWrite: n,
	cacheRead: n,
	output: n,
});

test("PlannerUsageStore keeps one row per runner + session, newest first", () => {
	const s = new PlannerUsageStore(":memory:");
	s.set("nova", "p1", {
		usd: 1,
		tokens: tk(1),
		at: "2026-12-01T00:00:00.000Z",
	});
	s.set("rho", "p1", { usd: 2, tokens: tk(2), at: "2026-12-02T00:00:00.000Z" });
	s.set("nova", "p1", {
		usd: 3,
		tokens: tk(3),
		at: "2026-12-03T00:00:00.000Z",
	});
	assert.deepEqual(s.list(), [
		{
			runner: "nova",
			session: "p1",
			usd: 3,
			tokens: tk(3),
			at: "2026-12-03T00:00:00.000Z",
		},
		{
			runner: "rho",
			session: "p1",
			usd: 2,
			tokens: tk(2),
			at: "2026-12-02T00:00:00.000Z",
		},
	]);
	s.close();
});

test("PlannerUsageStore keeps turns and peakContext (FOX-114); a report without them has none", () => {
	const s = new PlannerUsageStore(":memory:");
	const at = "2026-12-01T00:00:00.000Z";
	s.set("nova", "p1", { usd: 1, tokens: tk(1), at, turns: 4, peakContext: 99 });
	s.set("rho", "p2", { usd: 1, tokens: tk(1), at });
	assert.deepEqual(
		s.list().map(({ session, turns, peakContext }) => ({
			session,
			turns,
			peakContext,
		})),
		[
			{ session: "p1", turns: 4, peakContext: 99 },
			{ session: "p2", turns: undefined, peakContext: undefined },
		],
	);
	assert.ok(!("turns" in (s.list()[1] ?? {})));
	s.close();
});

test("migration 0003-planner-context adds the columns to an old planner_usage, keeps its rows, and skips a hub.db without the table", () => {
	const m = HUB_MIGRATIONS.find((x) => x.id === "0003-planner-context");
	assert.ok(m);
	const db = new DatabaseSync(":memory:");
	m.run(db); // no table: nothing to do
	db.exec(`CREATE TABLE planner_usage (
		runner TEXT NOT NULL, session TEXT NOT NULL, usd REAL NOT NULL,
		tokens TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (runner, session))`);
	db.prepare(
		"INSERT INTO planner_usage VALUES ('nova', 'p1', 1, ?, '2026-12-01T00:00:00.000Z')",
	).run(JSON.stringify(tk(1)));
	m.run(db);
	m.run(db); // twice is harmless
	const row = db.prepare("SELECT * FROM planner_usage").get();
	assert.equal(row?.session, "p1");
	assert.equal(row?.turns, null);
	assert.equal(row?.peak_context, null);
	db.close();
});
