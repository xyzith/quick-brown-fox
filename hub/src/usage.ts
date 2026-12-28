import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ContextStats, PlannerUsage, RunnerId, Tokens } from "@fox/shared";

/**
 * Planner sessions' usage (FOX-98), in the hub's SQLite file (its own
 * connection, like DailyStore): one row per runner + session with the
 * absolute totals its runner last reported, so a repeat replaces it and
 * nothing is counted twice. Not tied to any ticket. `turns` and
 * `peak_context` (FOX-114) are NULL for a runner from before FOX-114; a
 * hub.db from before has them through migration `0003-planner-context`.
 */
export class PlannerUsageStore {
	readonly #db: DatabaseSync;

	constructor(path: string) {
		if (path !== ":memory:") {
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			chmodSync(dirname(path), 0o700);
		}
		this.#db = new DatabaseSync(path);
		this.#db.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE IF NOT EXISTS planner_usage (
				runner TEXT NOT NULL,
				session TEXT NOT NULL,
				usd REAL NOT NULL,
				tokens TEXT NOT NULL,
				at TEXT NOT NULL,
				turns INTEGER,
				peak_context INTEGER,
				PRIMARY KEY (runner, session)
			);
		`);
	}

	close() {
		this.#db.close();
	}

	set(
		runner: RunnerId,
		session: string,
		u: { usd: number; tokens: Tokens; at: string } & ContextStats,
	) {
		this.#db
			.prepare(
				`INSERT INTO planner_usage (runner, session, usd, tokens, at, turns, peak_context)
				VALUES (?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (runner, session) DO UPDATE SET
					usd = excluded.usd, tokens = excluded.tokens, at = excluded.at,
					turns = excluded.turns, peak_context = excluded.peak_context`,
			)
			.run(
				runner,
				session,
				u.usd,
				JSON.stringify(u.tokens),
				u.at,
				u.turns ?? null,
				u.peakContext ?? null,
			);
	}

	/** Every planner's row, newest activity first. */
	list(): PlannerUsage[] {
		return this.#db
			.prepare(
				"SELECT runner, session, usd, tokens, at, turns, peak_context FROM planner_usage ORDER BY at DESC",
			)
			.all()
			.map((r) => ({
				runner: r.runner as RunnerId,
				session: r.session as string,
				usd: r.usd as number,
				tokens: JSON.parse(r.tokens as string) as Tokens,
				at: r.at as string,
				...(r.turns !== null && { turns: Number(r.turns) }),
				...(r.peak_context !== null && { peakContext: Number(r.peak_context) }),
			}));
	}
}
