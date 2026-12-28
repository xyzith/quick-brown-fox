import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type CleanupCandidate, expiredGroups } from "../src/cleanup.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-12T00:00:00Z");
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
/** Archived `days` ago with no activity since. */
const archived = (
	id: string,
	days: number,
	parent?: string,
): CleanupCandidate => ({
	id,
	...(parent && { parent }),
	archivedAt: ago(days),
	lastActivity: ago(days + 1),
});

describe("expiredGroups (FOX-108)", () => {
	test("a top-level session archived past the days goes; one within them stays", () => {
		const s = [archived("old", 40), archived("new", 10)];
		assert.deepEqual(expiredGroups(s, 30, NOW), [["old"]]);
	});

	test("0 days deletes nothing", () => {
		assert.deepEqual(expiredGroups([archived("old", 4000)], 0, NOW), []);
	});

	test("activity after the archive, or never archived: kept", () => {
		const s: CleanupCandidate[] = [
			{ id: "woke", archivedAt: ago(40), lastActivity: ago(2) },
			{ id: "ended", lastActivity: ago(400) },
		];
		assert.deepEqual(expiredGroups(s, 30, NOW), []);
	});

	test("a marked session stays with its workers (FOX-283)", () => {
		const s: CleanupCandidate[] = [
			{ ...archived("m", 40), marked: true },
			archived("w", 40, "m"),
			archived("old", 40),
		];
		assert.deepEqual(expiredGroups(s, 30, NOW), [["old"]]);
	});

	test("a manager takes every worker along, workers first; a worker never goes alone", () => {
		const s: CleanupCandidate[] = [
			archived("m", 40),
			archived("w1", 40, "m"),
			archived("w2", 200, "m"),
			{ id: "w3", parent: "m", lastActivity: ago(41) },
			{ id: "live", lastActivity: ago(1) },
			archived("w4", 500, "live"),
		];
		assert.deepEqual(expiredGroups(s, 30, NOW), [["w1", "w2", "w3", "m"]]);
	});
});
