import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { clockProof, wholeLines } from "./fixtures/util.ts";

function clocks(t: TestContext) {
	const clock = { date: 100_000, sinceStart: 0 };
	t.mock.method(Date, "now", () => clock.date);
	t.mock.method(performance, "now", () => clock.sinceStart);
	return {
		pass(ms: number) {
			clock.date += ms;
			clock.sinceStart += ms;
		},
		step(ms: number) {
			clock.date += ms;
		},
	};
}

test("clockProof: a moment reached stays reached when the clock steps back", (t) => {
	const clock = clocks(t);
	const reached = clockProof(103_000);
	clock.pass(2_999);
	assert.equal(reached(), false);
	clock.pass(1);
	assert.equal(reached(), true);
	clock.step(-1_500);
	assert.equal(reached(), true);
});

test("clockProof: a clock set back before the moment does not put it off", (t) => {
	const clock = clocks(t);
	const reached = clockProof(103_000);
	clock.pass(1_000);
	assert.equal(reached(), false);
	clock.step(-1_500);
	clock.pass(1_999);
	assert.equal(reached(), false);
	clock.pass(1);
	assert.equal(reached(), true);
});

test("clockProof: a clock that steps ahead past the moment has reached it", (t) => {
	const clock = clocks(t);
	const reached = clockProof(103_000);
	assert.equal(reached(), false);
	clock.step(3_000);
	assert.equal(reached(), true);
});

test("wholeLines: a last line still being written is left out", () => {
	assert.deepEqual(wholeLines(""), []);
	assert.deepEqual(wholeLines('{"a"'), []);
	assert.deepEqual(wholeLines('{"a":1}\n{"b"'), ['{"a":1}']);
	assert.deepEqual(wholeLines('{"a":1}\n\n{"b":2}\n'), ['{"a":1}', '{"b":2}']);
});
