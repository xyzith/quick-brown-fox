/**
 * Cleaning up archived sessions (FOX-108): which sessions a runner deletes
 * for its retention days. Pure; SessionManager.removeExpired does the
 * deleting.
 */

const DAY_MS = 86_400_000;

/** What the rule reads of one session on disk. */
export interface CleanupCandidate {
	id: string;
	/** Its manager, for a worker. */
	parent?: string;
	/** When it was 封存ed (ISO). */
	archivedAt?: string;
	/** Marked by the owner (FOX-283). */
	marked?: boolean;
	/** out.jsonl's mtime, else its creation (ISO), as session.list says. */
	lastActivity: string;
}

/**
 * The groups to delete: a top-level session (no parent) archived with no
 * activity since, longer than `days` before `now`, with every worker whose
 * parent it is, workers first. A marked one stays, its workers too. A worker
 * never qualifies on its own. 0 days = none.
 */
export function expiredGroups(
	sessions: readonly CleanupCandidate[],
	days: number,
	now: number,
): string[][] {
	if (days <= 0) return [];
	const before = new Date(now - days * DAY_MS).toISOString();
	const workers = new Map<string, string[]>();
	for (const s of sessions)
		if (s.parent)
			workers.set(s.parent, [...(workers.get(s.parent) ?? []), s.id]);
	return sessions
		.filter(
			(s) =>
				!s.parent &&
				!s.marked &&
				s.archivedAt !== undefined &&
				s.archivedAt >= s.lastActivity &&
				s.archivedAt < before,
		)
		.map((s) => [...(workers.get(s.id) ?? []), s.id]);
}
