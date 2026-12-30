import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { parseRunnerFrame } from "../src/frames.ts";
import {
	MAX_SUBJECT,
	matchesCommit,
	mergeConflicts,
	parseDependsOn,
	parseTestOutput,
	parseTicketId,
	squashLookup,
	squashTitle,
	subjectProblem,
	TICKET_TRAILER,
	testRunNote,
	ticketRef,
} from "../src/tickets.ts";

describe("a ticket's commit", () => {
	test("squashTitle: the prefix follows the kind, a ticket without one is a feature", () => {
		assert.deepEqual(
			[undefined, "feature", "bug", "refactor", "docs", "art"].map((kind) =>
				squashTitle({ kind }, "x"),
			),
			["feat: x", "feat: x", "fix: x", "refactor: x", "docs: x", "art: x"],
		);
	});

	test("subjectProblem: one line, not too long, no ticket number, no prefix of its own", () => {
		assert.equal(subjectProblem("show the hash on the page"), undefined);
		assert.equal(subjectProblem("x".repeat(MAX_SUBJECT)), undefined);
		for (const [v, why] of [
			[undefined, /needs --subject/],
			["  ", /needs --subject/],
			["a\nb", /several lines/],
			["x".repeat(MAX_SUBJECT + 1), /over/],
			["do fox-42 things", /leave out the ticket number/],
			["feat: a", /leave out the prefix/],
			["fix(web)!: a", /leave out the prefix/],
		] as const)
			assert.match(subjectProblem(v) ?? "", why);
	});

	test("matchesCommit: the full hash or its start, of the recorded commit or a squash not confirmed yet", () => {
		const t = {
			commit: "a1b2c3d4".repeat(5),
			squashes: [{ commit: "99887766".repeat(5), head: "f".repeat(40) }],
		};
		for (const q of [t.commit, "a1b2c3d4", "A1B2C3D4", " 99887766 "])
			assert.equal(matchesCommit(t, q), true, q);
		for (const q of ["", "a1b", "b2c3d4a1", "ffffffff", "page"])
			assert.equal(matchesCommit(t, q), false, q);
	});
});

describe("parseTestOutput", () => {
	test("sums TAP summaries and maps this ticket's [FOX-N ACn] tags only (FOX-67)", () => {
		const out = [
			"ok 1 - dark page [FOX-7 AC1]",
			"not ok 2 - toggle persists [FOX-7 AC2]",
			"ok 3 - toggle shows [FOX-7 AC2]",
			"ok 4 - both [FOX-7 AC1] [FOX-7 AC3]",
			"not ok 5 - another ticket's [FOX-8 AC1]",
			"not ok 6 - no ticket [AC4]",
			"ok 7 - FOX-70 is not FOX-7 [FOX-70 AC5]",
			"    ok 8 - nested in a describe [FOX-7 AC6]",
			"# pass 3",
			"# fail 1",
			"# pass 10",
			"# fail 0",
		].join("\n");
		assert.deepEqual(parseTestOutput(out, 7), {
			pass: 13,
			fail: 1,
			criteria: {
				AC1: "passing",
				AC2: "failing",
				AC3: "passing",
				AC6: "passing",
			},
		});
		assert.deepEqual(parseTestOutput(out, 8).criteria, { AC1: "failing" });
		assert.deepEqual(parseTestOutput("nothing", 7), {
			pass: 0,
			fail: 0,
			criteria: {},
		});
	});
	test("# SKIP / # TODO lines count for no criterion, any case (FOX-78)", () => {
		const out = [
			"ok 1 - only skipped [FOX-9 AC1] # SKIP no browser",
			"not ok 2 - only todo [FOX-9 AC2] # TODO later",
			"ok 3 - ran [FOX-9 AC3]",
			"ok 4 - skipped [FOX-9 AC3] # SKIP",
			"not ok 5 - ran [FOX-9 AC4]",
			"ok 6 - skipped [FOX-9 AC4] # skip",
			"not ok 7 - todo next to a pass [FOX-9 AC5] # todo",
			"ok 8 - ran [FOX-9 AC5]",
			"ok 9 - a \\# SKIP in the name [FOX-9 AC6]",
			"# pass 5",
			"# fail 2",
		].join("\n");
		assert.deepEqual(parseTestOutput(out, 9), {
			pass: 5,
			fail: 2,
			criteria: {
				AC3: "passing",
				AC4: "failing",
				AC5: "passing",
				AC6: "passing",
			},
		});
	});
});

describe("mergeConflicts (#34)", () => {
	const head = "a".repeat(40);
	const check = {
		head,
		base: "main",
		baseHead: "b".repeat(40),
		files: ["x.ts"],
		at: "t",
	};
	const delivery = { branch: "fox/x", head, at: "t" };
	test("only a review ticket's check of its current hand-in, and only with files", () => {
		assert.deepEqual(
			mergeConflicts({ status: "review", delivery, mergeCheck: check }),
			["x.ts"],
		);
		const none: Parameters<typeof mergeConflicts>[0][] = [
			{ status: "review", delivery, mergeCheck: { ...check, files: [] } },
			{ status: "review", delivery },
			{ status: "ready", delivery, mergeCheck: check },
			{
				status: "review",
				delivery: { ...delivery, head: "c".repeat(40) },
				mergeCheck: check,
			},
		];
		for (const t of none) assert.equal(mergeConflicts(t), undefined);
	});
});

test('ticketRef writes FOX-<id>; parseTicketId reads 42, "42", "#42", "FOX-42", "fox-42", the old prefix (FOX-172) and nothing else', () => {
	assert.equal(ticketRef(42), "FOX-42");
	const old = `${"nh".toUpperCase()}-42`;
	for (const v of [42, "42", "#42", "FOX-42", "fox-42", " Fox-42 ", old])
		assert.equal(parseTicketId(v), 42, String(v));
	for (const v of [
		0,
		-1,
		1.5,
		"0",
		"FOX-0",
		"FOX42",
		"#FOX-42",
		"N-42",
		"42a",
		"ticket 42",
		"",
		null,
		undefined,
		[42],
	])
		assert.equal(parseTicketId(v), undefined, String(v));
	assert.deepEqual(parseDependsOn(["FOX-3", "#3", 4, "fox-4"]), [3, 4]);
});

test("squashLookup finds a ticket's squash by its trailer", async () => {
	const dir = await mkdtemp(join(tmpdir(), "squash-lookup-"));
	const sh = (cmd: string) =>
		execFileSync("bash", ["-c", cmd], { cwd: dir, encoding: "utf8" }).trim();
	try {
		sh("git init -q && git config user.name t && git config user.email t@t");
		const commit = (trailer: string, id: number) => {
			sh(`git commit -q --allow-empty -m s -m '${trailer}: ${id}'`);
			return sh("git rev-parse HEAD");
		};
		const now = commit(TICKET_TRAILER, 17);
		commit("Other", 7);
		// grep finds nothing: exit 1.
		assert.equal(sh(`${squashLookup(7)} || true`), "");
		assert.equal(sh(squashLookup(17)), `${now} 17`);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

describe("ticket list frames (FOX-109)", () => {
	test("list goes with or without the session's own ticket", () => {
		const f = { t: "ticket", rid: "r", session: "s", op: "list", args: {} };
		assert.equal(parseRunnerFrame(JSON.stringify(f))?.t, "ticket");
		assert.deepEqual(parseRunnerFrame(JSON.stringify({ ...f, ticket: 4 })), {
			...f,
			ticket: 4,
		});
		assert.equal(
			parseRunnerFrame(JSON.stringify({ ...f, ticket: "x" })),
			undefined,
		);
	});
});

test("a killed run counts the tests after the last summary one by one: no suite, SKIP or TODO (FOX-186)", () => {
	const out = [
		"ok 1 - summed below",
		"# pass 4",
		"# fail 1",
		"    ok 1 - nested",
		"      ---",
		"      type: 'test'",
		"      ...",
		"    not ok 2 - broken [FOX-7 AC1]",
		"      ---",
		"      type: 'test'",
		"      stack: |-",
		"        ok 9 - part of the message",
		"      ...",
		"not ok 1 - the suite",
		"  ---",
		"  type: 'suite'",
		"  ...",
		"ok 2 - later # SKIP",
		"not ok 3 - someday # TODO",
		"ok 4 - no yaml",
	].join("\n");
	assert.deepEqual(parseTestOutput(out, 7, true), {
		pass: 6,
		fail: 2,
		criteria: { AC1: "failing" },
	});
	const whole = parseTestOutput(out, 7);
	assert.deepEqual([whole.pass, whole.fail], [4, 1]);
});

test("testRunNote says why a run did not end well (FOX-186)", () => {
	assert.equal(testRunNote({ ok: true }), "");
	assert.equal(testRunNote({ ok: false }), " (script failed)");
	const killed = { ok: false, timedOut: true } as const;
	assert.equal(testRunNote(killed), " (timed out)");
	assert.equal(
		testRunNote({ ...killed, unfinished: ["a"] }),
		" (timed out, 1 file not finished)",
	);
	assert.equal(
		testRunNote({ ...killed, unfinished: ["a", "b"] }),
		" (timed out, 2 files not finished)",
	);
});
