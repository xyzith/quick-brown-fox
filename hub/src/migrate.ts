import type { DatabaseSync } from "node:sqlite";

/**
 * A one-time change to the hub's data (FOX-76): `.claude/rules/migrations.md`.
 * `id` is `NNNN-name`; `run` gets the hub.db connection inside a transaction.
 */
export interface HubMigration {
	id: string;
	run(db: DatabaseSync): void;
}

/** A migration that threw; its changes were rolled back. */
export class MigrationError extends Error {
	constructor(
		readonly id: string,
		cause: unknown,
	) {
		super(`migration ${id} failed: ${(cause as Error)?.message ?? cause}`, {
			cause,
		});
	}
}

/**
 * Run the `migrations` hub.db has no record of, in list order (FOX-76).
 * With any pending, `snapshot(first pending id)` runs first (it throws:
 * nothing runs).
 * Each runs in its own transaction together with its record (`id`, `at`);
 * one that throws is rolled back and stops the rest (MigrationError).
 * Returns the ids it ran.
 */
export function migrateHub(
	db: DatabaseSync,
	migrations: readonly HubMigration[],
	o: { snapshot: (first: string) => void; now?: () => string },
): string[] {
	db.exec(
		"CREATE TABLE IF NOT EXISTS migrations (id TEXT PRIMARY KEY, at TEXT NOT NULL)",
	);
	const done = new Set(
		db
			.prepare("SELECT id FROM migrations")
			.all()
			.map((r) => r.id as string),
	);
	const pending = migrations.filter((m) => !done.has(m.id));
	if (!pending.length) return [];
	o.snapshot(pending[0].id);
	const now = o.now ?? (() => new Date().toISOString());
	const record = db.prepare("INSERT INTO migrations (id, at) VALUES (?, ?)");
	for (const m of pending) {
		db.exec("BEGIN IMMEDIATE");
		try {
			// A promise would commit before its work: refuse it (rolled back).
			const r: unknown = m.run(db);
			if (r instanceof Promise)
				throw new Error(
					"run returned a promise; hub migrations are synchronous",
				);
			record.run(m.id, now());
			db.exec("COMMIT");
		} catch (e) {
			db.exec("ROLLBACK");
			throw new MigrationError(m.id, e);
		}
	}
	return pending.map((m) => m.id);
}
