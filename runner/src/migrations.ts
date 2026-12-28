import { AGENTS_MIGRATION } from "./agents.ts";
import type { RunnerMigration } from "./migrate.ts";

/**
 * The runner's one-time migrations, in the order they run (FOX-76). Append
 * only; never change or remove one that has shipped:
 * `.claude/rules/migrations.md`.
 */
export const RUNNER_MIGRATIONS: readonly RunnerMigration[] = [
	AGENTS_MIGRATION,
	// 0002 is gone (FOX-281): only state from before the project's rename needed it.
];
