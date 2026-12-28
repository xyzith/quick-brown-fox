/**
 * FOX-117 end to end: the 全部封存… test of e2e-confirm.test.ts
 * (「… [FOX-91 AC3]」) is stable. Per the ticket's decision D1 the proof runs
 * that file in child processes, the same tsx / node --test / TAP call as
 * .fox/test-e2e (cwd runner/), and reads the result: the whole file
 * once (earlier FOX-91 tests leave ended sessions behind, AC1's setting),
 * and the FOX-91 AC3 test alone ten times in a row (AC2). A few checks on
 * that test's source make sure it waits for the archive count and still
 * checks what it checked before.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { childTestEnv, run } from "./fixtures/util.ts";

const RUNNER = fileURLToPath(new URL("../", import.meta.url));
const FILE = "test/e2e-confirm.test.ts";
const TAG = "[FOX-91 AC3]";

const runConfirm = (...extra: string[]) =>
	run(
		"npx",
		[
			"tsx",
			"--test",
			"--test-concurrency=1",
			"--test-timeout=300000",
			"--test-reporter=tap",
			...extra,
			FILE,
		],
		{ cwd: RUNNER, env: childTestEnv() },
	);

/** The TAP summary's count for `key` (`# pass 3`), or NaN. */
const summary = (out: string, key: string) =>
	Number(out.match(new RegExp(`^# ${key} (\\d+)$`, "m"))?.[1]);

const tail = (out: string, lines = 60) =>
	out.split("\n").slice(-lines).join("\n");

/** The FOX-91 AC3 test's source: from its name to the next test. */
async function ac3Source(): Promise<string> {
	const src = await readFile(
		new URL(FILE, new URL("../", import.meta.url)),
		"utf8",
	);
	const at = src.indexOf(TAG);
	assert.ok(at >= 0, `${FILE} has no test tagged ${TAG}`);
	const end = src.indexOf("btest(", at);
	return src.slice(at, end < 0 ? undefined : end);
}

test("the whole e2e-confirm.test.ts passes, its FOX-91 AC3 test included (it runs after earlier FOX-91 tests left ended sessions); that test waits for n+1 session.archive, waits a little and checks it is still n+1, and still checks N follows the list, 取消 sends nothing and one fox-session-archive-all [FOX-117 AC1] [FOX-117 AC3]", {
	timeout: 900_000,
}, async () => {
	const r = await runConfirm();
	const out = r.stdout + r.stderr;
	assert.doesNotMatch(out, /^\s*not ok /m, `a test failed:\n${tail(out)}`);
	assert.equal(r.code, 0, `exit ${r.code}:\n${tail(out)}`);
	assert.equal(summary(out, "fail"), 0, tail(out));
	assert.ok(summary(out, "pass") > 1, tail(out));
	assert.equal(summary(out, "pass"), summary(out, "tests"), tail(out));
	const ac3 = out
		.split("\n")
		.filter((l) => /^\s*(not )?ok \d+ - /.test(l) && l.includes(TAG));
	assert.equal(ac3.length, 1, `the FOX-91 AC3 test ran once:\n${tail(out)}`);
	assert.match(ac3[0], /^\s*ok \d+ - /, ac3[0]);
	assert.doesNotMatch(ac3[0], /# SKIP|# TODO/, ac3[0]);

	const body = await ac3Source();
	// AC3: what the test checked before is still checked.
	assert.match(body, /shown\(sec, "Cancel"\)\.click\(\)/, "取消 is pressed");
	assert.match(
		body,
		/assert\.equal\(await events\(\), 0\)/,
		"取消 fires no fox-session-archive-all",
	);
	assert.match(
		body,
		/`Archive \$\{n \+ 1\}`/,
		"N follows the list (確認封存 n+1 個)",
	);
	assert.match(
		body,
		/assert\.equal\(await events\(\), 1/,
		"one fox-session-archive-all",
	);
	for (const s of ["a", "b", "c"])
		assert.match(
			body,
			new RegExp(`info\\(${s}\\)\\)\\?\\.archived`),
			`${s} archived`,
		);
	// AC1: after the click it waits for the count to reach n+1, then
	// after a short wait checks it is still exactly n+1.
	const click = body.search(/shown\(sec, `Archive \$\{n \+ 1\}`\)\.click\(\)/);
	assert.ok(click >= 0, "確認封存 n+1 個 is clicked");
	const after = body.slice(click);
	const wait = after.search(
		/waitFor\([^;]*?sock\.count\("session\.archive"\)[^;]*?n \+ 1/,
	);
	assert.ok(
		wait >= 0,
		"after the click, the test waits until session.archive reaches n+1",
	);
	const rest = after.slice(wait);
	const nap = rest.search(/\b(sleep|waitForTimeout)\(/);
	assert.ok(nap >= 0, "it waits a little after the count reached n+1");
	assert.match(
		rest.slice(nap),
		/assert\.equal\(\s*sock\.count\("session\.archive"\) - before,\s*n \+ 1/,
		"then checks the count is still exactly n+1",
	);
});

test("the FOX-91 AC3 test of e2e-confirm.test.ts alone passes 10 runs in a row [FOX-117 AC2]", {
	timeout: 1_500_000,
}, async () => {
	for (let i = 1; i <= 10; i++) {
		const r = await runConfirm("--test-name-pattern=FOX-91 AC3");
		const out = r.stdout + r.stderr;
		const why = `run ${i} of 10 failed (exit ${r.code}):\n${tail(out)}`;
		assert.doesNotMatch(out, /^\s*not ok /m, why);
		assert.equal(r.code, 0, why);
		assert.equal(summary(out, "fail"), 0, why);
		assert.equal(summary(out, "pass"), 1, why);
		assert.match(out, /^\s*ok \d+ - .*\[FOX-91 AC3\]/m, why);
	}
});
