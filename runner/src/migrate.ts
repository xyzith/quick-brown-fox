import { join } from "node:path";
import type { RunnerPaths } from "./paths.ts";
import { readJson, writePrivate } from "./store.ts";

/** What a runner migration gets (FOX-76). */
export interface RunnerMigrationContext {
	paths: RunnerPaths;
	home: string;
	log: (msg: string) => void;
}

/**
 * A one-time change to this runner's own state or config (FOX-76):
 * `.claude/rules/migrations.md`. `id` is `NNNN-name`.
 */
export interface RunnerMigration {
	id: string;
	run(ctx: RunnerMigrationContext): void | Promise<void>;
}

/** One run's record in `<stateDir>/migrations.json`. */
export interface MigrationRecord {
	id: string;
	at: string;
}

/**
 * Run the `migrations` this runner's state dir has no record of, in list
 * order, recording each in `<stateDir>/migrations.json` once it returned
 * (FOX-76). The first that throws stops the rest: its id is returned (and
 * logged with the error), unrecorded, so the next start tries it again.
 */
export async function migrateRunner(
	migrations: readonly RunnerMigration[],
	ctx: RunnerMigrationContext,
	now = () => new Date().toISOString(),
): Promise<string | undefined> {
	const path = join(ctx.paths.stateDir, "migrations.json");
	const saved = await readJson<unknown>(path);
	const records: MigrationRecord[] = Array.isArray(saved) ? saved : [];
	const done = new Set(records.map((r) => r.id));
	for (const m of migrations) {
		if (done.has(m.id)) continue;
		try {
			await m.run(ctx);
		} catch (e) {
			ctx.log(`migration ${m.id} failed: ${(e as Error)?.message ?? e}`);
			return m.id;
		}
		records.push({ id: m.id, at: now() });
		await writePrivate(path, `${JSON.stringify(records, null, 1)}\n`);
		ctx.log(`migration ${m.id} done`);
	}
	return undefined;
}
