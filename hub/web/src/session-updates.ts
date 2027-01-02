import type { SessionInfo } from "../../../shared/src/index.ts";

/** `sessions` with each update in place of its session; null takes it off. */
export function withUpdates(
	sessions: SessionInfo[],
	updates: Iterable<[string, SessionInfo | null]>,
): SessionInfo[] {
	const left = new Map(updates);
	const kept = sessions.flatMap((s) => {
		const u = left.get(s.sessionId);
		left.delete(s.sessionId);
		return u === undefined ? [s] : u ? [u] : [];
	});
	return [...[...left.values()].filter((s) => s !== null), ...kept];
}
