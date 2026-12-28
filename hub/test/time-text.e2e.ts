/**
 * FOX-87 AC1 / AC2: the shared time text helpers (shared/src/time-text.ts,
 * re-exported from @fox/shared). Dates are built in local time and
 * `now` is passed in, so the results do not depend on the time zone.
 * Not a *.test.ts: only .fox/test-e2e runs it.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { dateTimeText, durationText, hhmm } from "@fox/shared";
import * as own from "../../shared/src/time-text.ts";

const S = 1000;
const M = 60 * S;
const H = 60 * M;
const D = 24 * H;

describe("durationText (FOX-87)", () => {
	test("durationText formats 0, 45s, 5m3s, 2h10m, 1d2h [FOX-87 AC1]", () => {
		assert.deepEqual(
			[0, 45 * S, 5 * M + 3 * S, 2 * H + 10 * M, D + 2 * H].map((ms) =>
				durationText(ms),
			),
			["0s", "45s", "5m3s", "2h10m", "1d2h"],
		);
	});

	test("durationText with { minutes: true } rounds to the nearest minute, at least 1m [FOX-87 AC1]", () => {
		const m = (ms: number) => durationText(ms, { minutes: true });
		assert.equal(m(5 * M + 3 * S), "5m");
		assert.equal(m(5 * M + 40 * S), "6m");
		assert.equal(m(2 * H + 10 * M), "2h10m");
		assert.equal(m(D + 2 * H), "1d2h");
		assert.equal(m(10 * S), "1m", "at least 1m");
		assert.equal(m(0), "1m", "at least 1m");
	});

	test("durationText lives in shared/src/time-text.ts, the same function as @fox/shared's [FOX-87 AC1]", () => {
		assert.equal(own.durationText, durationText);
		assert.equal(own.dateTimeText, dateTimeText);
		assert.equal(own.hhmm, hhmm);
	});
});

describe("dateTimeText and hhmm (FOX-87)", () => {
	const at = new Date(2025, 11, 4, 13, 27).toISOString();

	test("dateTimeText: this year's time is 「12/4 13:27」 [FOX-87 AC2]", () => {
		assert.equal(dateTimeText(at, new Date(2025, 11, 20, 8, 0)), "12/4 13:27");
		assert.equal(
			dateTimeText(
				new Date(2025, 0, 5, 9, 5).toISOString(),
				new Date(2025, 6, 1),
			),
			"1/5 09:05",
			"month and day unpadded, HH:MM padded",
		);
	});

	test("dateTimeText: another year's time is 「2025/12/4 13:27」 [FOX-87 AC2]", () => {
		assert.equal(
			dateTimeText(at, new Date(2026, 0, 15, 8, 0)),
			"2025/12/4 13:27",
		);
	});

	test("dateTimeText: an invalid value comes back unchanged [FOX-87 AC2]", () => {
		assert.equal(dateTimeText("not a date"), "not a date");
		assert.equal(dateTimeText("", new Date(2025, 0, 1)), "");
	});

	test("dateTimeText without now uses the current year; hhmm is local HH:MM [FOX-87 AC2]", () => {
		const d = new Date();
		d.setHours(7, 3, 0, 0);
		assert.equal(
			dateTimeText(d.toISOString()),
			`${d.getMonth() + 1}/${d.getDate()} 07:03`,
		);
		assert.equal(hhmm(new Date(2025, 11, 4, 13, 27).getTime()), "13:27");
		assert.equal(hhmm(new Date(2025, 11, 4, 9, 5).getTime()), "09:05");
	});
});
