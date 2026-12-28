import assert from "node:assert/strict";
import { test } from "node:test";
import {
	dateTimeText,
	durationText,
	hhmm,
	resetText,
} from "../src/time-text.ts";

const S = 1000;
const M = 60 * S;
const H = 60 * M;
const D = 24 * H;

test("durationText: 0s / 45s / 5m3s / 2h10m / 1d2h, seconds floored (FOX-87)", () => {
	assert.equal(durationText(0), "0s");
	assert.equal(durationText(-5 * S), "0s");
	assert.equal(durationText(45 * S + 999), "45s");
	assert.equal(durationText(5 * M + 3 * S), "5m3s");
	assert.equal(durationText(5 * M), "5m0s");
	assert.equal(durationText(2 * H + 10 * M + 59 * S), "2h10m");
	assert.equal(durationText(H), "1h0m");
	assert.equal(durationText(D + 2 * H + 59 * M), "1d2h");
});

test("durationText minutes: to the nearest minute, at least 1m (FOX-43, FOX-87)", () => {
	const min = (ms: number) => durationText(ms, { minutes: true });
	assert.equal(min(5 * M), "5m");
	assert.equal(min(5 * M - 10 * S), "5m");
	assert.equal(min(10 * S), "1m");
	assert.equal(min(0), "1m");
	assert.equal(min(130 * M + 900), "2h10m");
	assert.equal(min(130 * M - 900), "2h10m");
	assert.equal(min(60 * M), "1h0m");
	assert.equal(min((26 * 60 + 20) * M), "1d2h");
	assert.equal(min((3 * 24 + 4) * H), "3d4h");
});

test("durationText floor minutes: whole minutes gone by, at least 1m (FOX-87)", () => {
	const floor = (ms: number) => durationText(ms, { minutes: "floor" });
	assert.equal(floor(29 * M + 59 * S), "29m");
	assert.equal(floor(30 * M), "30m");
	assert.equal(floor(10 * S), "1m");
	assert.equal(floor(2 * H + 10 * M + 59 * S), "2h10m");
});

test("dateTimeText: M/D HH:MM this year, Y/M/D HH:MM another, invalid as is (FOX-87)", () => {
	const now = new Date(2026, 11, 4, 20, 0);
	const iso = (...a: [number, number, number, number, number]) =>
		new Date(...a).toISOString();
	assert.equal(dateTimeText(iso(2026, 11, 4, 13, 27), now), "12/4 13:27");
	assert.equal(dateTimeText(iso(2026, 0, 2, 3, 4), now), "1/2 03:04");
	assert.equal(dateTimeText(iso(2025, 11, 4, 13, 27), now), "2025/12/4 13:27");
	assert.equal(dateTimeText("nope", now), "nope");
	assert.equal(dateTimeText(""), "");
});

test("hhmm: local HH:MM (FOX-87)", () => {
	assert.equal(hhmm(new Date(2026, 0, 1, 9, 5).getTime()), "09:05");
});

test("resetText: HH:MM today, with the date on another day (FOX-120)", () => {
	const now = new Date(2026, 11, 10, 9, 0);
	assert.equal(
		resetText(new Date(2026, 11, 10, 23, 59).getTime(), now),
		"23:59",
	);
	assert.equal(
		resetText(new Date(2026, 11, 11, 0, 5).getTime(), now),
		"12/11 00:05",
	);
	assert.equal(
		resetText(new Date(2026, 11, 14, 14, 0).getTime(), now),
		"12/14 14:00",
	);
	assert.equal(
		resetText(new Date(2027, 0, 2, 8, 0).getTime(), now),
		"2027/1/2 08:00",
	);
});
