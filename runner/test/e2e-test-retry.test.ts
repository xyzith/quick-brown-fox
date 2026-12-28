/**
 * FOX-191: the repo's own `.fox/test-e2e` runs a failed e2e file once
 * more: passed then, it counts as passed and the output calls it flaky;
 * failed again, it is a failure, counted once. Run on a copy of the script
 * in a small temp tree whose e2e files note each of their own runs.
 */
import assert from "node:assert/strict";
import {
	cp,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseTestOutput } from "@fox/shared";
import { childTestEnv, run } from "./fixtures/util.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
/** The made-up ticket the temp tree's tests carry. */
const TICKET = 9001;

const STEADY = "runner/test/e2e-steady.test.ts";
/** Fails on its first run only. */
const WOBBLY = "runner/test/e2e-wobbly.test.ts";
/** Fails on every run. */
const BROKEN = "hub/test/broken.e2e.ts";

let tmp: string;

/** An e2e file: notes its run in `runs.log`, one passing test and one that throws when `fails` (code; `nth` run = 1, 2, …). */
const e2eFile = (file: string, ac: string, fails: string) => `
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { test } from "node:test";
const log = ${JSON.stringify(join(tmp, "runs.log"))};
const file = ${JSON.stringify(file)};
appendFileSync(log, file + "\\n");
const nth = readFileSync(log, "utf8").split("\\n").filter((l) => l === file).length;
test(file + " sound", () => {});
test(file + " checked [FOX-${TICKET} ${ac}]", () => assert.ok(!(${fails})));
`;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-fox191-retry-"));
	// The whole folder: the script may use files next to it.
	await cp(join(ROOT, ".fox"), join(tmp, ".fox"), { recursive: true });
	await symlink(join(ROOT, "node_modules"), join(tmp, "node_modules"));
	for (const [file, ac, fails] of [
		[STEADY, "AC1", "false"],
		[WOBBLY, "AC2", "nth === 1"],
		[BROKEN, "AC3", "true"],
	]) {
		await mkdir(join(tmp, dirname(file)), { recursive: true });
		await writeFile(join(tmp, file), e2eFile(file, ac, fails));
	}
});
after(() => rm(tmp, { recursive: true, force: true }));

/** The script on `files`: its exit code, output, the counts and criteria the runner reads from it, and how often each file ran. */
async function testE2e(...files: string[]) {
	await rm(join(tmp, "runs.log"), { force: true });
	const r = await run("bash", [".fox/test-e2e", ...files], {
		cwd: tmp,
		env: childTestEnv(),
	});
	const ran = (await readFile(join(tmp, "runs.log"), "utf8")).split("\n");
	return {
		code: r.code,
		// Quoted: in a failure's message it must not read as this run's TAP.
		out: `${r.stdout}\n${r.stderr}`.replace(/^/gm, "| "),
		...parseTestOutput(r.stdout, TICKET),
		runs: files.map((f) => ran.filter((l) => l === f).length),
	};
}

test("an e2e file that fails once and passes on its rerun: run twice (the passing file once), exit 0, no failure counted, its criterion passing, and the output names it as flaky [FOX-191 AC4]", async () => {
	const r = await testE2e(STEADY, WOBBLY);
	assert.deepEqual(r.runs, [1, 2], `runs of each file:\n${r.out}`);
	assert.equal(r.code, 0, r.out);
	assert.deepEqual([r.pass, r.fail], [4, 0], r.out);
	assert.deepEqual(r.criteria, { AC1: "passing", AC2: "passing" }, r.out);
	assert.match(r.out, /flaky/i);
	assert.ok(r.out.includes(WOBBLY), `names the flaky file:\n${r.out}`);
	const steady = r.out.split("\n").filter((l) => /flaky/i.test(l));
	assert.ok(!steady.some((l) => l.includes(STEADY)), steady.join("\n"));
});

test("an e2e file that fails on its rerun too: run twice and no more, exit non-zero, its failed test counted once and not called flaky [FOX-191 AC5]", async () => {
	const r = await testE2e(STEADY, BROKEN);
	assert.deepEqual(r.runs, [1, 2], `runs of each file:\n${r.out}`);
	assert.notEqual(r.code, 0, r.out);
	assert.deepEqual([r.pass, r.fail], [3, 1], r.out);
	assert.deepEqual(r.criteria, { AC1: "passing", AC3: "failing" }, r.out);
	const flaky = r.out.split("\n").filter((l) => /flaky/i.test(l));
	assert.ok(!flaky.some((l) => l.includes(BROKEN)), flaky.join("\n"));
});
