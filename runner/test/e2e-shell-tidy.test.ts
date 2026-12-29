/**
 * FOX-79: the e2e shell never passes silently without running tests.
 * test-e2e refuses an empty file list, and e2e-main.test.ts names a file in
 * e2e-main/ that is not a module.
 */
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { childTestEnv, repoFiles, run } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

const isE2e = (f: string) =>
	/^runner\/test\/e2e[^/]*\.test\.ts$/.test(f) ||
	/^hub\/test\/[^/]+\.e2e\.ts$/.test(f) ||
	/^runner\/test\/e2e-main\//.test(f);

/**
 * A copy of the repo's files in a temp dir, `keep` deciding which, with the
 * real node_modules linked in.
 */
async function repoCopy(prefix: string, keep: (f: string) => boolean) {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	for (const f of repoFiles(ROOT).filter(keep)) {
		await mkdir(join(dir, f, ".."), { recursive: true });
		await cp(join(ROOT, f), join(dir, f));
	}
	await symlink(join(ROOT, "node_modules"), join(dir, "node_modules"));
	return dir;
}
const minimal = (f: string) =>
	f === ".fox/test-e2e" ||
	f === ".fox/run-e2e.mjs" ||
	f === "package.json" ||
	f === "runner/package.json" ||
	f === "hub/package.json" ||
	f === "shared/package.json";

/** `.fox/test-e2e` in `dir` with exactly `env` (plus PATH and HOME). */
const testE2e = (dir: string, env: NodeJS.ProcessEnv, ...args: string[]) =>
	run("bash", [".fox/test-e2e", ...args], {
		cwd: dir,
		env: {
			PATH: process.env.PATH,
			HOME: process.env.HOME,
			...env,
		},
	});

/** Lines `ok N - <name>` (or `not ok`) whose name has `tag`. */
const tapLines = (out: string, tag: string, ok: "ok" | "not ok") =>
	out
		.split("\n")
		.filter((l) => new RegExp(`^\\s*${ok} \\d+ - `).test(l) && l.includes(tag));

test("test-e2e with no runner/test/e2e*.test.ts and no hub/test/*.e2e.ts exits non-zero, says so on stderr and runs no runner test [FOX-79 AC2]", {
	timeout: 120_000,
}, async () => {
	const dir = await repoCopy("fox-fox79-ac2-", minimal);
	try {
		await mkdir(join(dir, "runner/test"), { recursive: true });
		// A unit test: run only if tsx is called with no files.
		writeFileSync(
			join(dir, "runner/test/sentinel.test.ts"),
			'import { writeFileSync } from "node:fs";\nwriteFileSync(new URL("../../sentinel-ran", import.meta.url), "x");\n',
		);
		const list = await testE2e(dir, childTestEnv(), "--list");
		assert.equal(list.stdout.trim(), "", "nothing to list");
		const r = await testE2e(dir, childTestEnv());
		assert.ok(!existsSync(join(dir, "sentinel-ran")), "no runner test ran");
		assert.doesNotMatch(r.stdout, /^\s*ok \d+ - /m, "no TAP results");
		assert.notEqual(r.code, 0, "exit code");
		assert.match(r.stderr, /e2e/i, "stderr names the missing e2e files");
		assert.match(
			r.stderr,
			/no |not found|none|沒有|找不到|0 /i,
			"stderr says none were found",
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

const GOOD_MODULE = [
	'import assert from "node:assert/strict";',
	'import { test } from "node:test";',
	'import type { MainCtx } from "../fixtures/e2e-main.ts";',
	"export function register(ctx: MainCtx) {",
	'\ttest("FOX-79 probe module sees the paired device", () => {',
	"\t\tassert.equal(ctx.device.runnerPub, ctx.runner.pub);",
	"\t});",
	"}",
	"",
].join("\n");

test("a .ts file in runner/test/e2e-main/ without export register makes e2e-main.test.ts fail before any module test, naming the file [FOX-79 AC3]", {
	timeout: 600_000,
}, async () => {
	const dir = await repoCopy(
		"fox-fox79-ac3-",
		(f) => !isE2e(f) || f === "runner/test/e2e-main.test.ts",
	);
	try {
		await mkdir(join(dir, "runner/test/e2e-main"), { recursive: true });
		writeFileSync(join(dir, "runner/test/e2e-main/probe-good.ts"), GOOD_MODULE);
		const shell = () =>
			run(
				"npx",
				[
					"tsx",
					"--test",
					"--test-reporter=tap",
					"--test-timeout=300000",
					"test/e2e-main.test.ts",
				],
				{ cwd: join(dir, "runner"), env: childTestEnv() },
			);
		const BAD = "zz-not-a-module-helper.ts";
		writeFileSync(
			join(dir, "runner/test/e2e-main", BAD),
			"export const shared = 1;\n",
		);
		const r = await shell();
		const all = `${r.stdout}\n${r.stderr}`;
		assert.notEqual(r.code, 0, "the shell fails");
		assert.equal(
			tapLines(r.stdout, "FOX-79 probe module", "ok").length,
			0,
			"no module test ran",
		);
		assert.ok(all.includes(BAD), `the failure names ${BAD}:\n${all}`);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
