import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	badConcept,
	badGoalText,
	badRef,
	CONCEPT_STALE,
	type Concept,
	type ConceptSummary,
	type ConceptVersion,
	type Goal,
	type GoalChange,
	MAX_GOALS,
	MAX_REFS,
	REF_STALE,
	type RefDoc,
	type RefSummary,
	type TicketRef,
} from "@fox/shared";

/** A refused concept write; `status` is the API's answer. */
export class ConceptError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 404 | 409 = 400,
	) {
		super(message);
	}
}

/**
 * The owner's concepts (FOX-138), in the hub's SQLite file (its own
 * connection, like DailyStore). Every write needs the version it is based
 * on, so two writers never overwrite each other unseen. AUTOINCREMENT: a
 * deleted concept's id is never given to another, which a discussion still
 * bound to the old one could then change. Goals (FOX-215) are written one at a
 * time by id, apart from the title and text: a change of them leaves `rev`
 * alone, and a save leaves them alone. `next_goal` keeps a deleted goal's id
 * from being used again. A save keeps the title and text it replaced in
 * `concept_versions` (FOX-235). Refs (FOX-272) are written one at a time too,
 * each with a `rev` and earlier versions of its own; `next_ref` is their
 * `next_goal`.
 */
export class ConceptStore {
	readonly #db: DatabaseSync;
	readonly #now: () => number;

	constructor(path: string, now: () => number = Date.now) {
		if (path !== ":memory:") {
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			chmodSync(dirname(path), 0o700);
		}
		this.#now = now;
		this.#db = new DatabaseSync(path);
		this.#db.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE IF NOT EXISTS concepts (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				title TEXT NOT NULL,
				text TEXT NOT NULL,
				rev INTEGER NOT NULL,
				updated_at TEXT NOT NULL,
				session TEXT,
				archived INTEGER NOT NULL DEFAULT 0,
				goals TEXT NOT NULL DEFAULT '[]',
				next_goal INTEGER NOT NULL DEFAULT 1,
				next_ref INTEGER NOT NULL DEFAULT 1
			);
			CREATE TABLE IF NOT EXISTS concept_versions (
				concept INTEGER NOT NULL,
				rev INTEGER NOT NULL,
				title TEXT NOT NULL,
				text TEXT NOT NULL,
				saved_at TEXT NOT NULL,
				PRIMARY KEY (concept, rev)
			);
			CREATE TABLE IF NOT EXISTS concept_refs (
				concept INTEGER NOT NULL,
				n INTEGER NOT NULL,
				title TEXT NOT NULL,
				read_when TEXT NOT NULL,
				text TEXT NOT NULL,
				rev INTEGER NOT NULL,
				saved_at TEXT NOT NULL,
				PRIMARY KEY (concept, n)
			);
			CREATE TABLE IF NOT EXISTS concept_ref_versions (
				concept INTEGER NOT NULL,
				n INTEGER NOT NULL,
				rev INTEGER NOT NULL,
				title TEXT NOT NULL,
				read_when TEXT NOT NULL,
				text TEXT NOT NULL,
				saved_at TEXT NOT NULL,
				PRIMARY KEY (concept, n, rev)
			);
		`);
	}

	close() {
		this.#db.close();
	}

	/** All of them, archived ones too, newest saved first. */
	list(): ConceptSummary[] {
		return this.#db
			.prepare(
				"SELECT id, title, updated_at, archived FROM concepts ORDER BY updated_at DESC, id DESC",
			)
			.all()
			.map((r) => ({
				id: Number(r.id),
				title: r.title as string,
				updatedAt: r.updated_at as string,
				archived: r.archived === 1,
			}));
	}

	get(id: number): Concept {
		const c = this.find(id);
		if (!c) throw new ConceptError("This concept no longer exists", 404);
		return c;
	}

	find(id: number): Concept | undefined {
		const r = this.#db
			.prepare(
				"SELECT id, title, text, rev, updated_at, session, archived, goals FROM concepts WHERE id = ?",
			)
			.get(id);
		if (!r) return undefined;
		return {
			id: Number(r.id),
			title: r.title as string,
			text: r.text as string,
			goals: JSON.parse(r.goals as string) as Goal[],
			refs: this.#refs(id),
			rev: Number(r.rev),
			updatedAt: r.updated_at as string,
			archived: r.archived === 1,
			...(r.session !== null && { session: r.session as string }),
		};
	}

	/** `session`: the session that records it; none = the owner's page. */
	add(
		c: { title?: unknown; text?: unknown; goals?: unknown },
		session?: string,
	): Concept {
		const { title, text } = checked(c);
		const texts = c.goals ?? [];
		if (!Array.isArray(texts)) throw new ConceptError("Bad goals");
		if (texts.length > MAX_GOALS) throw new ConceptError(TOO_MANY_GOALS);
		const goals = texts.map(
			(t, i): Goal => ({ id: `G${i + 1}`, text: goalText(t), done: false }),
		);
		const { lastInsertRowid } = this.#db
			.prepare(
				`INSERT INTO concepts (title, text, rev, updated_at, session, goals, next_goal)
				VALUES (?, ?, 1, ?, ?, ?, ?)`,
			)
			.run(
				title,
				text,
				this.#stamp(),
				session ?? null,
				JSON.stringify(goals),
				goals.length + 1,
			);
		return this.get(Number(lastInsertRowid));
	}

	/**
	 * Saves the version made from `c.rev`; refused once a newer one is there.
	 * An absent title or text stays as it is. The version it replaces is kept.
	 */
	save(
		id: number,
		c: { title?: unknown; text?: unknown; rev?: unknown },
		session?: string,
	): Concept {
		const old = this.get(id);
		if (c.rev !== old.rev) throw new ConceptError(CONCEPT_STALE, 409);
		const { title, text } = checked({
			title: c.title ?? old.title,
			text: c.text ?? old.text,
		});
		this.#transaction(() => {
			this.#db
				.prepare(
					`INSERT INTO concept_versions (concept, rev, title, text, saved_at)
					VALUES (?, ?, ?, ?, ?)`,
				)
				.run(id, old.rev, old.title, old.text, old.updatedAt);
			this.#db
				.prepare(
					`UPDATE concepts SET title = ?, text = ?, rev = rev + 1,
						updated_at = ?, session = COALESCE(?, session)
					WHERE id = ?`,
				)
				.run(title, text, this.#stamp(), session ?? null, id);
		});
		return this.get(id);
	}

	/** The versions before the current one, newest first (FOX-235). */
	versions(id: number): ConceptVersion[] {
		this.get(id);
		return this.#db
			.prepare(
				"SELECT rev, title, text, saved_at FROM concept_versions WHERE concept = ? ORDER BY rev DESC",
			)
			.all(id)
			.map((r) => ({
				rev: Number(r.rev),
				title: r.title as string,
				text: r.text as string,
				savedAt: r.saved_at as string,
			}));
	}

	/** One change of its goals; like archiving, no new version of the text. */
	changeGoal(id: number, change: GoalChange): Concept {
		const c = this.get(id);
		let goals: Goal[];
		if (change.action === "add") {
			if (c.goals.length >= MAX_GOALS) throw new ConceptError(TOO_MANY_GOALS);
			const text = goalText(change.text);
			const r = this.#db
				.prepare(
					"UPDATE concepts SET next_goal = next_goal + 1 WHERE id = ? RETURNING next_goal - 1 AS n",
				)
				.get(id);
			goals = [...c.goals, { id: `G${r?.n}`, text, done: false }];
		} else {
			this.checkGoals(id, [change.goal]);
			if (change.action === "delete")
				goals = c.goals.filter((g) => g.id !== change.goal);
			else {
				const patch =
					change.action === "edit"
						? { text: goalText(change.text) }
						: { done: change.action === "check" };
				goals = c.goals.map((g) =>
					g.id === change.goal ? { ...g, ...patch } : g,
				);
			}
		}
		this.#setGoals(id, goals);
		return { ...c, goals };
	}

	/** The goals of a ticket that is done; ones deleted since are left out. */
	tick(id: number, done: string[]) {
		this.#setGoals(
			id,
			this.get(id).goals.map((g) =>
				done.includes(g.id) ? { ...g, done: true } : g,
			),
		);
	}

	/** Refuses, by name, an id that is none of the concept's goals. */
	checkGoals(id: number, ids: string[]) {
		checkIds("goal", this.get(id).goals, ids);
	}

	#setGoals(id: number, goals: Goal[]) {
		this.#db
			.prepare("UPDATE concepts SET goals = ? WHERE id = ?")
			.run(JSON.stringify(goals), id);
	}

	#refs(id: number): RefSummary[] {
		return this.#db
			.prepare(
				"SELECT n, title, read_when, rev FROM concept_refs WHERE concept = ? ORDER BY n",
			)
			.all(id)
			.map(refSummary);
	}

	getRef(id: number, ref: string): RefDoc {
		this.checkRefs(id, [ref]);
		const r = this.#db
			.prepare("SELECT * FROM concept_refs WHERE concept = ? AND n = ?")
			.get(id, refNumber(ref)) as SqlRow;
		return refDoc(r);
	}

	/** Of the refs `ids`, those the concept still has, in full. */
	readRefs(id: number, ids: string[]): TicketRef[] {
		return this.#db
			.prepare("SELECT * FROM concept_refs WHERE concept = ? ORDER BY n")
			.all(id)
			.map(refDoc)
			.filter((r) => ids.includes(r.id))
			.map(({ id, title, when, text }) => ({ id, title, when, text }));
	}

	/** Like a goal's, a ref's change is no new version of the concept. */
	addRef(
		id: number,
		c: { title?: unknown; when?: unknown; text?: unknown },
	): RefDoc {
		if (this.get(id).refs.length >= MAX_REFS)
			throw new ConceptError(`A concept has at most ${MAX_REFS} refs`);
		const { title, when, text } = checkedRef(c);
		let n = 0;
		this.#transaction(() => {
			n = Number(
				this.#db
					.prepare(
						"UPDATE concepts SET next_ref = next_ref + 1 WHERE id = ? RETURNING next_ref - 1 AS n",
					)
					.get(id)?.n,
			);
			this.#db
				.prepare(
					`INSERT INTO concept_refs (concept, n, title, read_when, text, rev, saved_at)
					VALUES (?, ?, ?, ?, ?, 1, ?)`,
				)
				.run(id, n, title, when, text, this.#stamp());
		});
		return this.getRef(id, `R${n}`);
	}

	/** As `save`, for one ref: what is absent stays, the old version is kept. */
	saveRef(
		id: number,
		ref: string,
		c: { title?: unknown; when?: unknown; text?: unknown; rev?: unknown },
	): RefDoc {
		const old = this.getRef(id, ref);
		if (c.rev !== old.rev) throw new ConceptError(REF_STALE, 409);
		const { title, when, text } = checkedRef({
			title: c.title ?? old.title,
			when: c.when ?? old.when,
			text: c.text ?? old.text,
		});
		const n = refNumber(ref);
		this.#transaction(() => {
			this.#db
				.prepare(
					`INSERT INTO concept_ref_versions (concept, n, rev, title, read_when, text, saved_at)
					SELECT concept, n, rev, title, read_when, text, saved_at
					FROM concept_refs WHERE concept = ? AND n = ?`,
				)
				.run(id, n);
			this.#db
				.prepare(
					`UPDATE concept_refs SET title = ?, read_when = ?, text = ?,
						rev = rev + 1, saved_at = ?
					WHERE concept = ? AND n = ?`,
				)
				.run(title, when, text, this.#stamp(), id, n);
		});
		return this.getRef(id, ref);
	}

	/** The versions before the current one, newest first. */
	refVersions(id: number, ref: string): RefDoc[] {
		this.checkRefs(id, [ref]);
		return this.#db
			.prepare(
				"SELECT * FROM concept_ref_versions WHERE concept = ? AND n = ? ORDER BY rev DESC",
			)
			.all(id, refNumber(ref))
			.map(refDoc);
	}

	/** With its earlier versions; its id is not used again. */
	removeRef(id: number, ref: string) {
		this.checkRefs(id, [ref]);
		this.#transaction(() => {
			for (const table of ["concept_refs", "concept_ref_versions"])
				this.#db
					.prepare(`DELETE FROM ${table} WHERE concept = ? AND n = ?`)
					.run(id, refNumber(ref));
		});
	}

	/** Refuses, by name, an id that is none of the concept's refs. */
	checkRefs(id: number, ids: string[]) {
		checkIds("ref", this.get(id).refs, ids);
	}

	/** Changes nothing else: neither `rev` nor the update time (FOX-203). */
	setArchived(id: number, archived: boolean): Concept {
		this.#db
			.prepare("UPDATE concepts SET archived = ? WHERE id = ?")
			.run(archived ? 1 : 0, id);
		return this.get(id);
	}

	remove(id: number) {
		this.get(id);
		this.#transaction(() => {
			for (const table of [
				"concept_versions",
				"concept_refs",
				"concept_ref_versions",
			])
				this.#db.prepare(`DELETE FROM ${table} WHERE concept = ?`).run(id);
			this.#db.prepare("DELETE FROM concepts WHERE id = ?").run(id);
		});
	}

	#transaction(work: () => void) {
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			work();
			this.#db.exec("COMMIT");
		} catch (e) {
			this.#db.exec("ROLLBACK");
			throw e;
		}
	}

	#stamp = () => new Date(this.#now()).toISOString();
}

function checked(c: { title?: unknown; text?: unknown }) {
	const bad = badConcept(c);
	if (bad) throw new ConceptError(bad);
	return { title: (c.title as string).trim(), text: c.text as string };
}

const TOO_MANY_GOALS = `A concept has at most ${MAX_GOALS} goals`;

function goalText(text: unknown): string {
	const bad = badGoalText(text);
	if (bad) throw new ConceptError(bad);
	return (text as string).trim();
}

function checkIds(what: "goal" | "ref", has: { id: string }[], ids: string[]) {
	const missing = ids.filter((id) => !has.some((x) => x.id === id));
	if (missing.length)
		throw new ConceptError(
			`The concept has no ${what} ${missing.join(", ")} (it has ${has.map((x) => x.id).join(", ") || "none"})`,
		);
}

type SqlRow = Record<string, unknown>;

const refSummary = (r: SqlRow): RefSummary => ({
	id: `R${r.n}`,
	title: r.title as string,
	when: r.read_when as string,
	rev: Number(r.rev),
});

const refDoc = (r: SqlRow): RefDoc => ({
	...refSummary(r),
	text: r.text as string,
	savedAt: r.saved_at as string,
});

/** Only for an id `checkRefs` let through. */
const refNumber = (ref: string) => Number(ref.slice(1));

function checkedRef(c: { title?: unknown; when?: unknown; text?: unknown }) {
	const bad = badRef(c);
	if (bad) throw new ConceptError(bad);
	return {
		title: (c.title as string).trim(),
		when: (c.when as string).trim(),
		text: c.text as string,
	};
}
