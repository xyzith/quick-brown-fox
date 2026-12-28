/**
 * FOX-275 end to end: the e2e tests that failed in the daily full test pass.
 * Each proof runs one real test in a child process (as
 * e2e-clock-proof.test.ts does) and requires that it ran and passed; the
 * retention test runs with the runner's first status arriving late
 * (fixtures/late-status.mjs).
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { childTestEnv, run } from "./fixtures/util.ts";

const RUNNER = fileURLToPath(new URL("../", import.meta.url));
const LATE = new URL("./fixtures/late-status.mjs", import.meta.url).href;
const LATE_MS = 400;

/** Runs the one test called `name` in `file`; its TAP output, line by line. */
async function rerun(file: string, name: string, env: NodeJS.ProcessEnv = {}) {
	const r = await run(
		"npx",
		[
			"tsx",
			"--test",
			"--test-timeout=120000",
			"--test-reporter=tap",
			`--test-name-pattern=${name.replace(/[[\](){}.*+?^$|\\/]/g, "\\$&")}`,
			file,
		],
		{ cwd: RUNNER, env: childTestEnv(env) },
	);
	return { code: r.code, lines: (r.stdout + r.stderr).split("\n") };
}

/** `name` ran once, not skipped, and passed; else fails with the child's own message. */
function assertRanAndPassed(
	{ code, lines }: Awaited<ReturnType<typeof rerun>>,
	name: string,
) {
	const bad = lines.findIndex((l) => /^\s*not ok /.test(l));
	if (bad >= 0) {
		const error = lines.findIndex((l, i) => i > bad && /^\s*error:/.test(l));
		const why = lines.slice(error < 0 ? bad + 1 : error, bad + 30);
		assert.fail(
			`the rerun test failed: ${why
				.map((l) => l.trim())
				.join("\n")
				.replace(/^error: (\|-\n)?/, "")}`,
		);
	}
	const tail = lines.slice(-40).join("\n");
	assert.equal(code, 0, `exit ${code}:\n${tail}`);
	const ran = lines.filter(
		(l) =>
			/^\s*ok \d+ - /.test(l) && l.includes(name) && !/# (SKIP|TODO)/.test(l),
	);
	assert.equal(ran.length, 1, `"${name}" ran once:\n${tail}`);
}

for (const [what, file, name] of [
	[
		"with the Weekly check form on the tab, emptying the daily tests' time and pressing its Save says in English that it is required [FOX-275 AC1]",
		"test/e2e-english.test.ts",
		"Daily tests, the time emptied: the toast says it is required, in English [FOX-88 AC4]",
	],
	[
		"at 1400px with the Weekly check form on the tab, the daily tests' settings row lines up [FOX-275 AC2]",
		"test/e2e-field-row-align.test.ts",
		"1400px, Daily tests: the Runner select, the Time box and Save are level and equally high, the two labels start level [FOX-141 AC2] [FOX-180 AC2]",
	],
	[
		"at 390px the Daily tests tab does not scroll sideways [FOX-275 AC3]",
		"test/e2e-field-row-align.test.ts",
		"390px, Daily tests: nothing scrolls sideways [FOX-141 AC6] [FOX-180 AC2]",
	],
	[
		"with the Weekly check form on the tab, the daily tests' Runner select shows a revoked runner on first load [FOX-275 AC4]",
		"test/e2e-runner-nits.test.ts",
		"daily test settings name a revoked runner: on first load the Runner select shows <name> (revoked) as its value [FOX-126 AC4]",
	],
])
	test(what, { timeout: 150_000 }, async () => {
		assertRanAndPassed(await rerun(file, name), name);
	});

test("with the runner's first status arriving late, the retention 0 test waits for the default 30 days and nothing is deleted [FOX-275 AC5]", {
	timeout: 150_000,
}, async () => {
	const file = "test/e2e-archive-cleanup.test.ts";
	const name =
		"with retention 0 nothing is deleted, however old its archive; the ack and the runner frame say 0 [FOX-108 AC8]";
	const dir = await mkdtemp(join(tmpdir(), "fox-late-status-"));
	try {
		const log = join(dir, "late.log");
		const r = await rerun(file, name, {
			NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${LATE}`.trim(),
			LATE_STATUS_FILE: basename(file),
			LATE_STATUS_MS: String(LATE_MS),
			LATE_STATUS_LOG: log,
		});
		assertRanAndPassed(r, name);
		const notes = (await readFile(log, "utf8").catch(() => ""))
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as { waited: number; days: number[] });
		assert.equal(notes.length, 1, "the one runner's first status was held");
		assert.ok(
			notes[0].waited >= LATE_MS - 5,
			`held for ${notes[0].waited}ms, want ${LATE_MS}`,
		);
		assert.ok(
			notes[0].days.every((d) => d === 30),
			`the test set 0 days before the first status came: ${notes[0].days}`,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
