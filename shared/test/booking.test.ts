import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	type BookingHistory,
	bookingBaseline,
	bookingSize,
	bookingUsd,
	isUsd,
	USD_MAX,
} from "../src/index.ts";

const done = (
	weight: BookingHistory["weight"],
	criteria: number,
	...usd: number[]
): BookingHistory[] => usd.map((u) => ({ weight, criteria, usd: u }));

describe("a booking's baseline (FOX-196)", () => {
	const small = done("light", 3, 5, 1, 3, 2, 4);
	const mid = done("light", 6, 10, 20);
	const heavy = done("heavy", 6, 40);
	const history = [...small, ...mid, ...heavy];

	test("the median of the same weight and criteria class (1–4, 5–7, 8+)", () => {
		assert.deepEqual(bookingBaseline(history, "light", 4), {
			usd: 3,
			tickets: 5,
			basis: "class",
		});
		const even = [...small, ...done("light", 1, 6)];
		assert.equal(bookingBaseline(even, "light", 1)?.usd, 3.5);
		const eight = done("light", 8, 7, 7, 7, 7, 7);
		assert.equal(
			bookingBaseline([...history, ...eight], "light", 12)?.basis,
			"class",
		);
	});

	test("too few of the class: the weight's; too few of the weight: all; none: nothing", () => {
		assert.deepEqual(bookingBaseline(history, "light", 5), {
			usd: 4,
			tickets: 7,
			basis: "weight",
		});
		assert.deepEqual(bookingBaseline(history, "heavy", 6), {
			usd: 4.5,
			tickets: 8,
			basis: "all",
		});
		assert.equal(bookingBaseline([], "light", 1), undefined);
	});

	test("only the last 10 done of the group count (FOX-209)", () => {
		const ten = (usd: number) => Array.from({ length: 10 }, () => usd);
		const recent = [
			...done("heavy", 6, ...ten(50)),
			...done("light", 6, ...ten(20)),
			...done("light", 6, ...ten(10)),
		];
		assert.deepEqual(bookingBaseline(recent, "light", 5), {
			usd: 20,
			tickets: 10,
			basis: "class",
		});
		assert.deepEqual(bookingBaseline(recent, "light", 1), {
			usd: 20,
			tickets: 10,
			basis: "weight",
		});
		assert.deepEqual(bookingBaseline(recent.slice(10), "heavy", 1), {
			usd: 20,
			tickets: 10,
			basis: "all",
		});
	});

	test("a set booking goes before the baseline", () => {
		const bookingBaseline = { usd: 3, tickets: 5, basis: "class" } as const;
		assert.equal(bookingUsd({ bookingBaseline }), 3);
		assert.equal(
			bookingUsd({ bookingBaseline, booking: { usd: 9, by: "owner" } }),
			9,
		);
		assert.equal(bookingUsd({}), undefined);
	});

	test("an amount is above 0 and at most USD_MAX", () => {
		for (const ok of [0.01, 4.2, USD_MAX]) assert.equal(isUsd(ok), true);
		for (const bad of [0, -1, NaN, Infinity, USD_MAX + 1, "4", null])
			assert.equal(isUsd(bad), false);
	});
});

describe("a booking against a 5-hour total (FOX-198)", () => {
	test("percent of the total; too big only over all of it", () => {
		const total = { totalUsd: 100 };
		assert.deepEqual(bookingSize(40, 100), {
			...total,
			usd: 40,
			percent: 40,
			tooBig: false,
		});
		assert.deepEqual(bookingSize(100, 100), {
			...total,
			usd: 100,
			percent: 100,
			tooBig: false,
		});
		assert.deepEqual(bookingSize(100.4, 100), {
			...total,
			usd: 100.4,
			percent: 100.4,
			tooBig: true,
		});
	});

	test("without a total or a booking it says why it cannot be judged", () => {
		assert.match(JSON.stringify(bookingSize(40, undefined)), /5-hour total/);
		assert.match(JSON.stringify(bookingSize(undefined, 100)), /no booking/);
	});
});
