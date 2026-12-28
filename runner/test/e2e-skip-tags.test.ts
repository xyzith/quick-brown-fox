/**
 * Test names here avoid the hash sign: node:test prints it as an escaped
 * directive, which must not make these tests' own results look skipped.
 *
 * FOX-78: parseTestOutput leaves out TAP lines with a # SKIP or # TODO
 * directive (any case), so a criterion proven only by skipped tests gets no
 * result; pass / fail totals still come from the # pass / # fail summary.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseTestOutput } from "@fox/shared";

const N = 4242;

describe("skipped and TODO tests do not count for a criterion (FOX-78)", () => {
	test("a criterion whose only test line is ok with a SKIP directive is left out [FOX-78 AC1]", () => {
		const out = [
			"TAP version 13",
			`ok 1 - dark page [FOX-${N} AC1] # SKIP no browser`,
			`ok 2 - control [FOX-${N} AC5]`,
			"1..2",
			"# pass 1",
			"# fail 0",
			"# skipped 1",
			"",
		].join("\n");
		const r = parseTestOutput(out, N);
		assert.equal("AC1" in r.criteria, false, "AC1 left out");
		assert.deepEqual(r.criteria, { AC5: "passing" });
	});

	test("a criterion whose only test line is not ok with a TODO directive is left out, not failing [FOX-78 AC2]", () => {
		const out = [
			"TAP version 13",
			`not ok 2 - not yet [FOX-${N} AC2] # TODO later`,
			`ok 3 - control [FOX-${N} AC5]`,
			"1..2",
			"# pass 1",
			"# fail 0",
			"# todo 1",
			"",
		].join("\n");
		const r = parseTestOutput(out, N);
		assert.equal("AC2" in r.criteria, false, "AC2 left out");
		assert.deepEqual(r.criteria, { AC5: "passing" });
	});

	test("a real ok next to a SKIP passes, a real not ok next to a lowercase skip fails, lowercase skip / todo alone are left out, totals follow the summary [FOX-78 AC3]", () => {
		const out = [
			"TAP version 13",
			`ok 1 - runs [FOX-${N} AC3]`,
			`ok 2 - skipped [FOX-${N} AC3] # SKIP no browser`,
			`not ok 3 - breaks [FOX-${N} AC4]`,
			`ok 4 - skipped [FOX-${N} AC4] # skip no browser`,
			`ok 5 - only skipped, lowercase [FOX-${N} AC6] # skip no browser`,
			`not ok 6 - only todo, lowercase [FOX-${N} AC7] # todo later`,
			"1..6",
			"# pass 1",
			"# fail 1",
			"# skipped 3",
			"# todo 1",
			"",
		].join("\n");
		const r = parseTestOutput(out, N);
		assert.deepEqual(r.criteria, { AC3: "passing", AC4: "failing" });
		assert.equal(r.pass, 1);
		assert.equal(r.fail, 1);
	});

	test("node:test's own TAP for a skipped, a todo and a passing test: only the passing one counts [FOX-78 AC1] [FOX-78 AC2]", () => {
		// The shape `node --test --test-reporter=tap` prints (indented subtests).
		const out = [
			"TAP version 13",
			"# Subtest: suite",
			`    # Subtest: browser [FOX-${N} AC1]`,
			`    ok 1 - browser [FOX-${N} AC1] # SKIP no browser`,
			"      ---",
			"      duration_ms: 0.1",
			"      ...",
			`    # Subtest: later [FOX-${N} AC2]`,
			`    not ok 2 - later [FOX-${N} AC2] # TODO later`,
			"      ---",
			"      duration_ms: 0.1",
			"      ...",
			`    # Subtest: runs [FOX-${N} AC5]`,
			`    ok 3 - runs [FOX-${N} AC5]`,
			"    1..3",
			"ok 1 - suite",
			"1..1",
			"# pass 1",
			"# fail 0",
			"",
		].join("\n");
		assert.deepEqual(parseTestOutput(out, N).criteria, { AC5: "passing" });
	});
});
