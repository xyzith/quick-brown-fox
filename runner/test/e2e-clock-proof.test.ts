/**
 * FOX-136 end to end: tests that used to depend on the time of day or on a
 * clock that never steps back pass whatever the clock does. As FOX-117 did,
 * each proof runs the real test in a child process (the tsx / node --test /
 * TAP call of .fox/test-e2e) and reads its result: in a time zone where
 * it is 22:xx now, or with the test process's Date behind or stepping back
 * (fixtures/skewed-clock.mjs). A light look at each test's source makes
 * sure it still checks what it checked before.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { childTestEnv, run } from "./fixtures/util.ts";

const RUNNER = fileURLToPath(new URL("../", import.meta.url));
const PRELOAD = new URL("./fixtures/skewed-clock.mjs", import.meta.url).href;

/** Runs `file` (only the tests matching `pattern`, if given); its TAP output. */
async function runTests(file: string, env: NodeJS.ProcessEnv, pattern = "") {
	const r = await run(
		"npx",
		[
			"tsx",
			"--test",
			"--test-concurrency=1",
			"--test-timeout=300000",
			"--test-reporter=tap",
			...(pattern ? [`--test-name-pattern=${pattern}`] : []),
			file,
		],
		{ cwd: RUNNER, env: childTestEnv(env) },
	);
	return { code: r.code, out: r.stdout + r.stderr };
}

/** Every test in the run passed, and exactly `count` of them have `name` in their name, none skipped. */
function assertPassed(
	{ code, out }: { code: number | null; out: string },
	name: string,
	count = 1,
) {
	const lines = out.split("\n");
	const bad = lines.findIndex((l) => /^\s*not ok /.test(l));
	assert.ok(
		bad < 0,
		`a test failed:\n${lines.slice(bad, bad + 25).join("\n")}`,
	);
	const tail = lines.slice(-60).join("\n");
	assert.equal(code, 0, `exit ${code}:\n${tail}`);
	const ran = lines.filter(
		(l) =>
			/^\s*ok \d+ - /.test(l) && l.includes(name) && !/# (SKIP|TODO)/.test(l),
	);
	assert.equal(ran.length, count, `${count} × "${name}" ran:\n${tail}`);
}

/** The source of the test in `file` whose name has `name`, up to the next test. */
async function sourceOf(file: string, name: string): Promise<string> {
	const src = await readFile(join(RUNNER, file), "utf8");
	const at = src.indexOf(name);
	assert.ok(at >= 0, `${file} has no test named "${name}"`);
	const rest = src.slice(at);
	const end = rest.search(/\n\s*test\(/);
	return end < 0 ? rest : rest.slice(0, end);
}

/**
 * A TZ where it is 22:xx now. Whole-hour zones from UTC-12 to UTC+14 cover
 * every hour of the day; POSIX names them the other way round (Etc/GMT-8 is
 * UTC+8).
 */
async function lateZone(): Promise<string> {
	let offset = 22 - new Date().getUTCHours();
	if (offset > 14) offset -= 24;
	const tz =
		offset === 0
			? "Etc/GMT"
			: `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
	const r = await run(process.execPath, ["-p", "new Date().getHours()"], {
		env: childTestEnv({ TZ: tz }),
	});
	// 23 when the hour turned just now: still late enough.
	assert.match(r.stdout.trim(), /^2[23]$/, `${tz} is late evening`);
	return tz;
}

interface ClockNote {
	event: "start" | "step";
	dateNow: number;
	newDate: number;
	real: number;
}

/** runTests with the test process's clock skewed, and what the clock did. */
async function runSkewed(
	file: string,
	skew: { lag?: number; step?: number; env?: NodeJS.ProcessEnv },
	pattern = "",
) {
	const dir = await mkdtemp(join(tmpdir(), "fox-clock-"));
	try {
		const log = join(dir, "clock.log");
		const r = await runTests(
			file,
			{
				...skew.env,
				NODE_OPTIONS:
					`${process.env.NODE_OPTIONS ?? ""} --import=${PRELOAD}`.trim(),
				SKEWED_CLOCK_FILE: basename(file),
				SKEWED_CLOCK_LAG_MS: String(skew.lag ?? 0),
				SKEWED_CLOCK_STEP_MS: String(skew.step ?? 0),
				SKEWED_CLOCK_LOG: log,
			},
			pattern,
		);
		const text = await readFile(log, "utf8").catch(() => "");
		const notes = text
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as ClockNote);
		assert.equal(
			notes.filter((n) => n.event === "start").length,
			1,
			`the clock was skewed in the test process only:\n${text}\n${r.out.slice(-3000)}`,
		);
		return { ...r, notes };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** Date.now() and new Date() were both about `ms` behind at `n`. */
function assertBehind(n: ClockNote | undefined, ms: number) {
	assert.ok(n, "the clock moved");
	for (const t of [n.dateNow, n.newDate])
		assert.ok(
			Math.abs(n.real - t - ms) < 2_500,
			`Date is ${ms}ms behind: ${JSON.stringify(n)}`,
		);
}

/** Seconds, and more than a loaded machine adds to the run being timed. */
const STEP = 8_000;

test("in the late evening, when a reset 3 hours away falls on tomorrow, the 工單 tab test of e2e-two-runners.test.ts passes and expects the reset with its date [FOX-136 AC1]", {
	timeout: 330_000,
}, async () => {
	const file = "test/e2e-two-runners.test.ts";
	const r = await runTests(file, { TZ: await lateZone() }, "FOX-6 AC11");
	assertPassed(r, "[FOX-6 AC11]");
	assert.match(
		await sourceOf(file, "[FOX-6 AC11]"),
		/resets at \$\{resetText\(/,
		"it expects the page's own reset text, date included",
	);
});

test("in the late evening, when a reset 2 hours away falls on tomorrow, the quota pause test of e2e-periodic-render.test.ts passes and expects the reset with its date [FOX-136 AC2]", {
	timeout: 330_000,
}, async () => {
	const file = "test/e2e-periodic-render.test.ts";
	const r = await runTests(file, { TZ: await lateZone() }, "FOX-77 AC7");
	assertPassed(r, "[FOX-77 AC7]");
	assert.match(
		await sourceOf(file, "[FOX-77 AC7]"),
		/resets at \$\{resetText\(/,
		"it expects the page's own reset text, date included",
	);
});

test("with the test process's clock seconds behind the file system's, the archived session test of sessions.test.ts passes and still checks archived, active again and restored [FOX-136 AC3]", {
	timeout: 330_000,
}, async () => {
	const file = "test/sessions.test.ts";
	const name =
		"an archived session lists as archived until something happens in it again";
	const r = await runSkewed(file, { lag: 5_000 }, name);
	assertBehind(r.notes[0], 5_000);
	assertPassed(r, name);
	assert.match(
		await sourceOf(file, name),
		/archived,\s*true\b[\s\S]*sm\.send\([\s\S]*archived,\s*undefined\b[\s\S]*setArchived\(id, undefined\)[\s\S]*archived,\s*undefined\b/,
		"archived; not after new activity; not once restored",
	);
});

test("with the test process's clock stepping back seconds while a ticket test is timed, the time limit tests of ticket-test-limit.ts pass and still check the least time each run takes [FOX-136 AC4]", {
	timeout: 330_000,
}, async () => {
	const r = await runSkewed("test/e2e-main.test.ts", {
		step: STEP,
		env: { E2E_ONLY: "ticket-test-limit" },
	});
	// Three timed runs: one under the limit, unit and e2e past it.
	const steps = r.notes.filter((n) => n.event === "step");
	assert.ok(
		steps.length >= 1,
		`the clock stepped back:\n${r.out.slice(-3000)}`,
	);
	for (const [i, n] of steps.entries()) assertBehind(n, STEP * (i + 1));
	assertPassed(r, "[FOX-124 AC5]", 3);
	assert.equal(steps.length, 3, "one step back in each timed run");
	const src = await readFile(
		join(RUNNER, "test/e2e-main/ticket-test-limit.ts"),
		"utf8",
	);
	assert.match(src, />=\s*UNDER\b/, "the run under the limit ran in full");
	assert.match(src, />=\s*LIMIT\b/, "the others reached the limit");
});

test("with the test process's clock stepping back seconds while the daily run is timed, e2e-daily-limit.test.ts passes and still checks both bounds of the run killed at the daily limit [FOX-136 AC5]", {
	timeout: 330_000,
}, async () => {
	const file = "test/e2e-daily-limit.test.ts";
	const r = await runSkewed(file, { step: STEP });
	const steps = r.notes.filter((n) => n.event === "step");
	assert.equal(
		steps.length,
		2,
		`the clock stepped back in the unit and the e2e suite:\n${r.out.slice(-3000)}`,
	);
	for (const [i, n] of steps.entries()) assertBehind(n, STEP * (i + 1));
	assertPassed(r, "scaled: in a daily run");
	const src = await sourceOf(file, "scaled: in a daily run");
	assert.match(src, />=\s*UNDER \+ DAILY\b/, "not killed before the limit");
	assert.match(src, /<\s*UNDER \+ OVER\b/, "killed before the script's end");
});
