/**
 * FOX-111 end to end: `npm test` prints a compact report, but
 * .fox/test-unit / .fox/test-e2e still print the TAP that the runner reads.
 *
 * Running the real suites here would recurse into this file, so the test
 * builds a sandbox: the repo's files as they are on disk (package.json
 * files, .fox scripts, doc check and docs, whatever the scripts call),
 * without the workspaces' test/ dirs, node_modules linked from the repo,
 * and a fake test set written below. The scripts are the repo's own, read
 * at test time.
 */
import assert from "node:assert/strict";
import {
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseTestOutput } from "@fox/shared";
import { childTestEnv, git, repoFiles, run } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TICKET = 999;

const dirs: string[] = [];
after(async () => {
	for (const d of dirs) await rm(d, { recursive: true, force: true });
});

/** A test file with `n` passing tests (some tagged) and the `extra` source. */
function testFile(label: string, n: number, extra = ""): string {
	const lines = [
		'import assert from "node:assert/strict";',
		'import { test } from "node:test";',
	];
	for (let i = 0; i < n; i++) {
		const tag = i % 50 === 0 ? ` [FOX-${TICKET} AC${((i / 50) % 3) + 1}]` : "";
		lines.push(
			`test(${JSON.stringify(`${label} passing case number ${i}${tag}`)}, () => { assert.equal(1 + ${i}, ${i + 1}); });`,
		);
	}
	lines.push(extra);
	return `${lines.join("\n")}\n`;
}

const SKIP = (label: string) =>
	`test(${JSON.stringify(`${label} skipped case [FOX-${TICKET} AC2]`)}, { skip: "not today" }, () => {});`;
const FAIL_NAME = "quiet sandbox failing case";
const FAIL_MSG = "quiet-sandbox-expected-message-7f3c";
const FAIL = `test(${JSON.stringify(`${FAIL_NAME} [FOX-${TICKET} AC3]`)}, () => {\n\tassert.equal(1, 2, ${JSON.stringify(FAIL_MSG)});\n});`;

/** The fake test files, path → source, with one failing unit and one failing e2e test. */
function fakeTests(): Record<string, string> {
	return {
		"shared/test/a.test.ts": testFile("shared a", 150, SKIP("shared a")),
		"shared/test/b.test.ts": testFile("shared b", 150),
		"hub/test/a.test.ts": testFile("hub a", 150),
		"hub/test/b.test.ts": testFile("hub b", 150, SKIP("hub b")),
		"hub/test/c.e2e.ts": testFile("hub e2e c", 20),
		"runner/test/a.test.ts": testFile("runner a", 150, FAIL),
		"runner/test/b.test.ts": testFile("runner b", 150),
		"runner/test/e2e-fake.test.ts": testFile(
			"runner e2e fake",
			30,
			`${SKIP("runner e2e fake")}\n${FAIL.replace(FAIL_NAME, `${FAIL_NAME} e2e`)}`,
		),
	};
}

const TEST_DIR = /^(shared|hub|runner)\/test\//;

/**
 * A copy of the repo without the workspaces' test dirs, with the fake `tests`.
 * The rules' paths: entries naming a file in those dirs are left out too, so
 * the doc check (FOX-127: such an entry must be a repo file) still passes.
 */
async function sandbox(tests = fakeTests()): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "fox-quiet-tests-"));
	dirs.push(dir);
	for (const f of repoFiles(ROOT)) {
		if (TEST_DIR.test(f)) continue;
		await mkdir(dirname(join(dir, f)), { recursive: true });
		if (/^\.claude\/rules\//.test(f)) {
			const text = await readFile(join(ROOT, f), "utf8");
			const kept = text
				.split("\n")
				.filter((l) => {
					const entry = /^\s*-\s*"?([^"*]+)"?\s*$/.exec(l)?.[1];
					return !(entry && TEST_DIR.test(entry));
				})
				.join("\n");
			await writeFile(join(dir, f), kept);
		} else await copyFile(join(ROOT, f), join(dir, f));
	}
	await symlink(join(ROOT, "node_modules"), join(dir, "node_modules"));
	for (const [f, src] of Object.entries(tests)) {
		await mkdir(dirname(join(dir, f)), { recursive: true });
		await writeFile(join(dir, f), src);
	}
	// The doc check lists files through git.
	git(dir, "init", "-q", "-b", "main");
	// test-unit runs biome check first (FOX-207); the generated files are not
	// laid out as it wants.
	const fix = await sh(dir, "npx", ["biome", "check", "--write"]);
	assert.equal(fix.code, 0, `biome check:\n${fix.stdout}${fix.stderr}`);
	return dir;
}

const sh = (dir: string, cmd: string, args: string[]) =>
	run(cmd, args, { cwd: dir, env: childTestEnv() });

/** What the runner sees in a run: counts, criteria and failing test names. */
function readTap(out: string) {
	const p = parseTestOutput(out, TICKET);
	let skipped = 0;
	for (const m of out.matchAll(/^#\s+skipped\s+(\d+)\s*$/gm))
		skipped += Number(m[1]);
	const failing = [...out.matchAll(/^\s*not ok \d+ - (.*?)\s*$/gm)]
		.map((m) => m[1])
		.sort();
	return { ...p, skipped, failing };
}

test(".fox/test-unit and .fox/test-e2e print TAP the runner reads exactly as a plain TAP run of the same tests [FOX-111 AC3]", async () => {
	const dir = await sandbox();
	const tap = ["tsx", "--test", "--test-reporter=tap"];

	// Before: the same files, run straight with an explicit TAP reporter.
	const refUnit: string[] = [];
	for (const ws of ["shared", "hub", "runner"])
		refUnit.push(
			(
				await sh(join(dir, ws), "npx", [
					...tap,
					"test/a.test.ts",
					"test/b.test.ts",
				])
			).stdout,
		);
	const refE2e = (
		await sh(join(dir, "runner"), "npx", [
			...tap,
			"--test-concurrency=1",
			"../hub/test/c.e2e.ts",
			"../runner/test/e2e-fake.test.ts",
		])
	).stdout;

	const unit = await sh(dir, "bash", [".fox/test-unit"]);
	const e2e = await sh(dir, "bash", [".fox/test-e2e"]);
	assert.notEqual(unit.code, 0, "test-unit exits non-zero with a failing test");
	assert.notEqual(e2e.code, 0, "test-e2e exits non-zero with a failing test");

	for (const [label, got, ref] of [
		["test-unit", unit.stdout, refUnit.join("\n")],
		["test-e2e", e2e.stdout, refE2e],
	] as const) {
		assert.match(
			got,
			/^TAP version 13$/m,
			`${label} prints TAP:\n${got.slice(0, 1500)}`,
		);
		const want = readTap(ref);
		assert.ok(
			want.pass > 0 && want.fail === 1 && want.skipped > 0,
			`reference ${label} is meaningful: ${JSON.stringify(want)}`,
		);
		assert.deepEqual(readTap(got), want, label);
	}
});

for (const failing of ["shared", "hub"])
	test(`.fox/test-unit still runs the runner's tests when ${failing} has a failing one [FOX-369 AC2]`, async () => {
		const dir = await sandbox(
			Object.fromEntries(
				["shared", "hub", "runner"].map((ws) => [
					`${ws}/test/a.test.ts`,
					testFile(ws, 3, ws === failing ? FAIL : ""),
				]),
			),
		);
		const r = await sh(dir, "bash", [".fox/test-unit"]);
		const out = `\n${r.stdout}${r.stderr}`;
		assert.deepEqual(
			readTap(r.stdout).failing,
			[`${FAIL_NAME} [FOX-${TICKET} AC3]`],
			out,
		);
		assert.ok(r.stdout.includes(FAIL_MSG), out);
		assert.match(
			r.stdout,
			/^ok \d+ - runner passing case number 2$/m,
			`the runner's tests are missing from the output:${out}`,
		);
		assert.notEqual(r.code, 0, "test-unit exits non-zero");
	});
