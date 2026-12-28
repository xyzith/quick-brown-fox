import assert from "node:assert/strict";
import { test } from "node:test";
import type { TicketEvent } from "@fox/shared";
import { fitShow, SHOW_EVENT_TEXT } from "../src/show-fit.ts";

const ev = (text: string): TicketEvent => ({
	at: "2026-01-01T00:00:00.000Z",
	by: "user",
	kind: "progress",
	text,
});
const answer = (events: TicketEvent[], story = "s") => ({
	ticket: { story },
	events,
	dependencies: [],
});

test("an answer within the budget is returned as it is", () => {
	const a = answer([ev("x".repeat(5000)), ev("short")]);
	assert.equal(fitShow(a, 100_000), a);
});

test("over the budget, long event texts are cut and marked", () => {
	const a = answer([ev("a".repeat(5000)), ev("b".repeat(5000)), ev("ok")]);
	const r = fitShow(a, 8000);
	assert.equal(r.omittedEvents, undefined);
	assert.deepEqual(
		r.events.map((e) => [e.text.length, e.truncated, e.textLength]),
		[
			[SHOW_EVENT_TEXT, true, 5000],
			[SHOW_EVENT_TEXT, true, 5000],
			[2, undefined, undefined],
		],
	);
	assert.ok(JSON.stringify(r).length <= 8000);
});

test("still over, the oldest events are left out and counted", () => {
	const events = Array.from({ length: 10 }, (_, i) => ev(`${i}`.repeat(3000)));
	const r = fitShow(answer(events), 7000);
	assert.ok(JSON.stringify(r).length <= 7000);
	assert.ok(r.events.length > 0);
	assert.equal((r.omittedEvents ?? 0) + r.events.length, 10);
	assert.equal(r.events.at(-1)?.text[0], "9");
});

test("a ticket too big by itself keeps no events and says how many", () => {
	const r = fitShow(answer([ev("a"), ev("b")], "s".repeat(10_000)), 5000);
	assert.deepEqual(r.events, []);
	assert.equal(r.omittedEvents, 2);
});
