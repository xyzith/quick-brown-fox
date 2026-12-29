import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test } from "node:test";
import {
	CONCEPT_STALE,
	type Goal,
	MAX_CONCEPT_TEXT,
	MAX_GOALS,
	MAX_REFS,
	REF_STALE,
} from "@fox/shared";
import { ConceptError, ConceptStore } from "../src/concepts.ts";
import { HUB_MIGRATIONS } from "../src/migrations.ts";

const tmp = mkdtempSync(join(tmpdir(), "fox-concepts-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const refused = (status: number, text: RegExp | string) => (e: unknown) =>
	e instanceof ConceptError &&
	e.status === status &&
	(typeof text === "string" ? e.message === text : text.test(e.message));

/** A store on a clock that goes on a second per write. */
function store(path = ":memory:") {
	let t = Date.parse("2026-01-01T00:00:00Z");
	return new ConceptStore(path, () => {
		t += 1000;
		return t;
	});
}

describe("ConceptStore (FOX-138)", () => {
	test("add, get, list: the newest saved first", () => {
		const s = store();
		const a = s.add({ title: "A", text: "a" });
		const b = s.add({ title: "B", text: "b" });
		assert.equal(a.rev, 1);
		assert.deepEqual(s.get(a.id), a);
		assert.deepEqual(
			s.list().map((c) => c.id),
			[b.id, a.id],
		);
		s.save(a.id, { title: "A2", rev: 1 });
		assert.deepEqual(
			s.list().map((c) => c.title),
			["A2", "B"],
		);
		assert.equal(s.get(a.id).text, "a", "a field left out stays");
	});

	test("a save based on an older version is refused and changes nothing", () => {
		const s = store();
		const { id } = s.add({ title: "A", text: "a" });
		const now = s.save(id, { title: "A", text: "theirs", rev: 1 });
		assert.equal(now.rev, 2);
		for (const rev of [1, 3, undefined])
			assert.throws(
				() => s.save(id, { title: "A", text: "mine", rev }),
				(e) => e instanceof ConceptError,
			);
		assert.throws(
			() => s.save(id, { text: "mine", rev: 1 }),
			refused(409, CONCEPT_STALE),
		);
		assert.deepEqual(s.get(id), now);
	});

	test("each save keeps the version it replaced (FOX-235)", () => {
		const s = store();
		const { id } = s.add({ title: "A", text: "a" });
		const other = s.add({ title: "O", text: "o" });
		assert.deepEqual(s.versions(id), []);
		const first = s.get(id);
		const second = s.save(id, { title: "B", text: "b", rev: 1 });
		s.save(id, { text: "c", rev: 2 });
		assert.throws(() => s.save(id, { text: "late", rev: 2 }), ConceptError);
		s.changeGoal(id, { action: "add", text: "g" });
		s.setArchived(id, true);
		assert.deepEqual(s.versions(id), [
			{ rev: 2, title: "B", text: "b", savedAt: second.updatedAt },
			{ rev: 1, title: "A", text: "a", savedAt: first.updatedAt },
		]);
		assert.deepEqual(s.versions(other.id), []);
		s.remove(id);
		assert.throws(() => s.versions(id), refused(404, /./));
	});

	test("nothing to save, too long, or not there", () => {
		const s = store();
		assert.throws(
			() => s.add({ title: " ", text: "a" }),
			refused(400, /title/),
		);
		assert.throws(() => s.add({ title: "A", text: "" }), refused(400, /text/));
		assert.throws(
			() => s.add({ title: "A", text: "x".repeat(MAX_CONCEPT_TEXT + 1) }),
			refused(400, /over/),
		);
		assert.throws(() => s.get(7), refused(404, /./));
		assert.throws(() => s.remove(7), refused(404, /./));
		assert.deepEqual(s.list(), []);
	});

	test("a deleted concept's id is not used again; the rest survives a reopen", () => {
		const path = join(tmp, "hub.db");
		const s = store(path);
		const a = s.add({ title: "A", text: "a" }, "session-1");
		const b = s.add({ title: "B", text: "b" });
		s.remove(b.id);
		s.close();
		const again = store(path);
		assert.deepEqual(again.get(a.id), a);
		assert.equal(a.session, "session-1");
		assert.ok(again.add({ title: "C", text: "c" }).id > b.id);
		again.close();
	});

	test("the owner's save keeps which discussion recorded it", () => {
		const s = store();
		const a = s.add({ title: "A", text: "a" }, "session-1");
		assert.equal(s.save(a.id, { text: "b", rev: 1 }).session, "session-1");
		assert.equal(
			s.save(a.id, { text: "c", rev: 2 }, "session-2").session,
			"session-2",
		);
	});
});

describe("archived concepts (FOX-203)", () => {
	test("setArchived changes only that; a save keeps it", () => {
		const s = store();
		const a = s.add({ title: "A", text: "a" });
		assert.equal(a.archived, false);
		assert.deepEqual(s.setArchived(a.id, true), { ...a, archived: true });
		assert.equal(s.list()[0]?.archived, true);
		assert.equal(s.save(a.id, { text: "b", rev: 1 }).archived, true);
		assert.equal(s.setArchived(a.id, false).archived, false);
		assert.throws(() => s.setArchived(7, true), refused(404, /./));
	});

	test("migration 0006-concept-archived adds the column to an old table, its concepts not archived, and skips a hub.db without the table", () => {
		const m = HUB_MIGRATIONS.find((x) => x.id === "0006-concept-archived");
		assert.ok(m);
		const db = new DatabaseSync(":memory:");
		m.run(db); // no table: nothing to do
		db.exec(`CREATE TABLE concepts (id INTEGER PRIMARY KEY AUTOINCREMENT,
			title TEXT NOT NULL, text TEXT NOT NULL, rev INTEGER NOT NULL,
			updated_at TEXT NOT NULL, session TEXT)`);
		db.exec(
			"INSERT INTO concepts VALUES (3, 'A', 'a', 2, '2026-01-01T00:00:00.000Z', NULL)",
		);
		m.run(db);
		m.run(db); // twice is harmless
		assert.deepEqual(
			{ ...db.prepare("SELECT * FROM concepts").get() },
			{
				id: 3,
				title: "A",
				text: "a",
				rev: 2,
				updated_at: "2026-01-01T00:00:00.000Z",
				session: null,
				archived: 0,
			},
		);
		db.close();
	});
});

describe("goals (FOX-215)", () => {
	const brief = (goals: Goal[]) =>
		goals.map((g) => `${g.id}${g.done ? "*" : ""} ${g.text}`);

	test("ids stay through edits and are not used again; no change is a new version", () => {
		const s = store();
		const a = s.add({ title: "A", text: "a", goals: ["one", " two "] });
		assert.deepEqual(brief(a.goals), ["G1 one", "G2 two"]);
		s.changeGoal(a.id, { action: "edit", goal: "G1", text: "uno" });
		s.changeGoal(a.id, { action: "delete", goal: "G2" });
		s.changeGoal(a.id, { action: "add", text: "three" });
		const now = s.changeGoal(a.id, { action: "check", goal: "G3" });
		assert.deepEqual(brief(now.goals), ["G1 uno", "G3* three"]);
		assert.deepEqual([now.rev, now.updatedAt], [a.rev, a.updatedAt]);
		// A save from before the changes is taken and leaves the goals alone.
		assert.deepEqual(s.save(a.id, { text: "b", rev: 1 }).goals, now.goals);
		assert.deepEqual(
			brief(s.changeGoal(a.id, { action: "uncheck", goal: "G3" }).goals),
			["G1 uno", "G3 three"],
		);
	});

	test("tick leaves out goals deleted since", () => {
		const s = store();
		const { id } = s.add({ title: "A", text: "a", goals: ["one", "two"] });
		s.changeGoal(id, { action: "delete", goal: "G1" });
		s.tick(id, ["G1", "G2"]);
		assert.deepEqual(brief(s.get(id).goals), ["G2* two"]);
	});

	test("refused: an unknown goal, no text, several lines, too many", () => {
		const s = store();
		const { id } = s.add({ title: "A", text: "a", goals: ["one"] });
		assert.throws(
			() => s.changeGoal(id, { action: "check", goal: "G9" }),
			refused(400, /no goal G9 \(it has G1\)/),
		);
		// What a ticket draft that links to the concept goes through.
		assert.throws(
			() => s.checkGoals(id, ["G1", "G9"]),
			refused(400, /no goal G9 \(it has G1\)/),
		);
		s.checkGoals(id, ["G1"]);
		for (const text of [" ", "two\nlines", "x".repeat(201)])
			assert.throws(
				() => s.changeGoal(id, { action: "add", text }),
				refused(400, /goal/i),
			);
		for (let i = 1; i < MAX_GOALS; i++)
			s.changeGoal(id, { action: "add", text: "more" });
		assert.throws(
			() => s.changeGoal(id, { action: "add", text: "more" }),
			refused(400, /at most/),
		);
		assert.equal(s.get(id).goals.length, MAX_GOALS);
	});

	test("migration 0007-concept-goals: old concepts start with none and count from G1", () => {
		const m = HUB_MIGRATIONS.find((x) => x.id === "0007-concept-goals");
		assert.ok(m);
		const path = join(tmp, "goals.db");
		const db = new DatabaseSync(path);
		m.run(db); // no table: nothing to do
		db.exec(`CREATE TABLE concepts (id INTEGER PRIMARY KEY AUTOINCREMENT,
			title TEXT NOT NULL, text TEXT NOT NULL, rev INTEGER NOT NULL,
			updated_at TEXT NOT NULL, session TEXT,
			archived INTEGER NOT NULL DEFAULT 0);
			INSERT INTO concepts VALUES (3, 'A', 'a', 2, '2026-01-01T00:00:00.000Z', NULL, 1)`);
		m.run(db);
		m.run(db); // twice is harmless
		db.close();
		const s = store(path);
		const c = s.get(3);
		assert.deepEqual([c.goals, c.rev, c.archived], [[], 2, true]);
		assert.deepEqual(
			brief(s.changeGoal(3, { action: "add", text: "first" }).goals),
			["G1 first"],
		);
		s.close();
	});
});

describe("refs (FOX-272)", () => {
	const doc = { title: "Rules", when: "Before drawing", text: "# Rules" };
	const withRef = () => {
		const s = store();
		const { id } = s.add({ title: "A", text: "a" });
		return { s, id, ref: s.addRef(id, doc) };
	};

	test("a concept lists its refs without their text; adding one is no new version", () => {
		const { s, id, ref } = withRef();
		assert.deepEqual(ref, { id: "R1", rev: 1, savedAt: ref.savedAt, ...doc });
		assert.deepEqual(s.getRef(id, "R1"), ref);
		const c = s.get(id);
		assert.deepEqual(c.refs, [
			{ id: "R1", title: doc.title, when: doc.when, rev: 1 },
		]);
		assert.equal(c.rev, 1);
		assert.deepEqual(s.versions(id), []);
	});

	test("a save keeps the version it replaced; a stale one is refused", () => {
		const { s, id, ref } = withRef();
		const now = s.saveRef(id, "R1", { text: "new", rev: 1 });
		assert.deepEqual(
			[now.rev, now.title, now.when, now.text],
			[2, doc.title, doc.when, "new"],
		);
		assert.deepEqual(s.refVersions(id, "R1"), [ref]);
		for (const rev of [1, 3, undefined])
			assert.throws(
				() => s.saveRef(id, "R1", { text: "mine", rev }),
				refused(409, REF_STALE),
			);
		assert.throws(
			() => s.saveRef(id, "R1", { title: " ", rev: 2 }),
			ConceptError,
		);
		assert.deepEqual(s.getRef(id, "R1"), now);
		s.saveRef(id, "R1", { title: "T3", rev: 2 });
		assert.deepEqual(s.refVersions(id, "R1"), [now, ref]);
	});

	test("a removed ref goes with its versions and its id is not used again", () => {
		const { s, id } = withRef();
		s.saveRef(id, "R1", { text: "new", rev: 1 });
		s.removeRef(id, "R1");
		assert.deepEqual(s.get(id).refs, []);
		assert.throws(() => s.getRef(id, "R1"), /no ref R1 \(it has none\)/);
		assert.throws(() => s.refVersions(id, "R1"), ConceptError);
		assert.throws(() => s.removeRef(id, "R1"), ConceptError);
		assert.equal(s.addRef(id, doc).id, "R2");
	});

	test("a ref is reached only through its own concept", () => {
		const { s, id } = withRef();
		const other = s.add({ title: "B", text: "b" }).id;
		assert.throws(() => s.getRef(other, "R1"), /no ref R1/);
		assert.throws(() => s.saveRef(other, "R1", { rev: 1 }), /no ref R1/);
		assert.throws(() => s.checkRefs(id, ["R1", "R9"]), /no ref R9 .*has R1/);
		s.remove(other);
		assert.equal(s.getRef(id, "R1").text, doc.text);
	});

	test("at most MAX_REFS refs", () => {
		const { s, id } = withRef();
		for (let i = 1; i < MAX_REFS; i++) s.addRef(id, doc);
		assert.throws(() => s.addRef(id, doc), /at most/);
	});

	test("migration 0009-concept-refs: old concepts start with none and count from R1", () => {
		const m = HUB_MIGRATIONS.find((x) => x.id === "0009-concept-refs");
		assert.ok(m);
		const path = join(tmp, "refs.db");
		const db = new DatabaseSync(path);
		m.run(db); // no table: nothing to do
		db.exec(`CREATE TABLE concepts (id INTEGER PRIMARY KEY AUTOINCREMENT,
			title TEXT NOT NULL, text TEXT NOT NULL, rev INTEGER NOT NULL,
			updated_at TEXT NOT NULL, session TEXT,
			archived INTEGER NOT NULL DEFAULT 0,
			goals TEXT NOT NULL DEFAULT '[]',
			next_goal INTEGER NOT NULL DEFAULT 1);
			INSERT INTO concepts (id, title, text, rev, updated_at)
			VALUES (3, 'A', 'a', 2, '2026-01-01T00:00:00.000Z')`);
		m.run(db);
		m.run(db); // twice is harmless
		db.close();
		const s = store(path);
		assert.deepEqual([s.get(3).refs, s.get(3).rev], [[], 2]);
		assert.equal(s.addRef(3, doc).id, "R1");
		s.close();
	});
});
