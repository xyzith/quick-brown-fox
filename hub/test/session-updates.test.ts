import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionInfo } from "../../shared/src/index.ts";
import { withUpdates } from "../web/src/session-updates.ts";

const s = (sessionId: string, title = "") =>
	({ sessionId, title }) as SessionInfo;

test("an update replaces its session in place and leaves the others", () => {
	const [a, b] = [s("a"), s("b")];
	const got = withUpdates([a, b], [["b", s("b", "new")]]);
	assert.deepEqual(got, [s("a"), s("b", "new")]);
	assert.equal(got[0], a);
});

test("an update of an unlisted session adds it", () => {
	assert.deepEqual(withUpdates([s("a")], [["b", s("b")]]), [s("b"), s("a")]);
});

test("null takes a session off; one not listed changes nothing", () => {
	const gone = new Map([
		["a", null],
		["x", null],
	]);
	assert.deepEqual(withUpdates([s("a"), s("b")], gone), [s("b")]);
});

test("several updates at once: each session gets its own", () => {
	assert.deepEqual(
		withUpdates(
			[s("a"), s("b"), s("c")],
			[
				["a", s("a", "1")],
				["b", null],
				["d", s("d")],
			],
		),
		[s("d"), s("a", "1"), s("c")],
	);
});
