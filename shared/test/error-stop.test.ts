import assert from "node:assert/strict";
import { test } from "node:test";
import {
	MAX_STOP_REASON,
	parseTicketStops,
	resultError,
} from "../src/error-stop.ts";

test("resultError: the message, else the errors, else the subtype, never success (FOX-357)", () => {
	const r = (e: object) => resultError({ type: "result", ...e });
	assert.equal(r({ subtype: "success", is_error: false }), undefined);
	assert.equal(r({ subtype: "success", result: "fine" }), undefined);
	assert.equal(
		r({ subtype: "success", is_error: true, result: " thrashing\n" }),
		"thrashing",
	);
	assert.equal(
		r({ subtype: "error_during_execution", is_error: true }),
		"error_during_execution",
	);
	assert.equal(
		r({
			subtype: "error_during_execution",
			is_error: true,
			errors: ["model overloaded", 1, "try later"],
		}),
		"model overloaded\ntry later",
	);
	assert.match(r({ subtype: "success", is_error: true }) ?? "", /without/);
});

test("parseTicketStops keeps the known fields and refuses a list with a bad one (FOX-357)", () => {
	const ok = {
		ticket: 1,
		sessionId: "s",
		reason: "boom",
		at: "2026-12-22T00:00:00Z",
	};
	assert.deepEqual(parseTicketStops([]), []);
	assert.deepEqual(parseTicketStops([{ ...ok, extra: 1 }]), [ok]);
	for (const bad of [
		undefined,
		{},
		[null],
		[ok, { ...ok, ticket: "1" }],
		[{ ...ok, sessionId: "" }],
		[{ ...ok, reason: "x".repeat(MAX_STOP_REASON + 1) }],
		[{ ...ok, at: "yesterday" }],
	])
		assert.equal(parseTicketStops(bad), undefined);
});
