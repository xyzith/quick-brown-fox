/**
 * FOX-67: the e2e layout that keeps tickets from colliding. .fox/test-e2e
 * finds its files itself, runner/test/e2e.test.ts is a shell
 * (e2e-main.test.ts) plus topic modules (e2e-main/*.ts), shared helpers live
 * in runner/test/fixtures/, and every tag names its ticket: [FOX-N ACn].
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { assertNoOwnHelpers } from "./fixtures/own-helpers.ts";
import { childTestEnv, repoFiles, run } from "./fixtures/util.ts";

const exec = promisify(execFile);
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

/** Test (and describe) names in a source file, as written. */
const NAME = /\b(test|btest|it|describe)\(\s*(["'`])((?:\\.|(?!\2)[^\\])*)\2/g;
function namesIn(source: string, kinds = ["test", "btest", "it"]) {
	return [...source.matchAll(NAME)]
		.filter((m) => kinds.includes(m[1]))
		.map((m) => m[3]);
}
const listed = async () =>
	(await exec("bash", [".fox/test-e2e", "--list"], { cwd: ROOT })).stdout
		.trim()
		.split("\n");
const trackedTests = () =>
	repoFiles(ROOT).filter((f) =>
		/^(runner|hub|shared)\/test\/.*\.(ts|mts|mjs)$/.test(f),
	);
test("test-e2e finds every runner/test/e2e*.test.ts and hub/test/*.e2e.ts once and nothing else, no unit test, module or fixture [FOX-67 AC1]", async () => {
	const found = await listed();
	assert.equal(new Set(found).size, found.length, "no file twice");
	assert.deepEqual(
		found.sort(),
		repoFiles(ROOT)
			.filter((f) =>
				/^(runner\/test\/e2e[^/]*\.test\.ts|hub\/test\/[^/]+\.e2e\.ts)$/.test(
					f,
				),
			)
			.sort(),
	);
});

/** The probes the shared run adds; the module's name has the E2E_ONLY filter. */
const ONLY = "slash";
const PROBE_MODULE = `runner/test/e2e-main/${ONLY}-probe-x.ts`;
const PROBES = {
	runner: "FOX-67 probe: a new runner e2e file",
	hub: "FOX-67 probe: a new hub e2e file",
	module: "FOX-67 probe: a new e2e-main module sees the shared paired device",
};

/**
 * One run for AC2 and AC4 (FOX-79: the e2e-main shell starts once): a copy
 * of the repo whose only e2e files are the shell, its modules and three new
 * ones (running the real suite from inside itself would recurse), run with
 * test-e2e under E2E_ONLY=slash, which selects the slash module and the new
 * module. Its TAP output, the test-e2e and shell the copy ran, and its
 * modules; each test judges its own criterion from it.
 */
let sharedRun:
	| Promise<{
			out: string;
			code: number | null;
			ran: Set<string>;
			copied: Record<string, string>;
			modules: string[];
	  }>
	| undefined;
const runShared = () => {
	sharedRun ??= (async () => {
		const tmp = await mkdtemp(join(tmpdir(), "fox-fox67-e2e-"));
		try {
			for (const f of repoFiles(ROOT)) {
				const e2e =
					/^runner\/test\/e2e[^/]*\.test\.ts$/.test(f) ||
					/^hub\/test\/[^/]+\.e2e\.ts$/.test(f);
				if (e2e && f !== "runner/test/e2e-main.test.ts") continue;
				await mkdir(join(tmp, f, ".."), { recursive: true });
				await cp(join(ROOT, f), join(tmp, f));
			}
			await symlink(join(ROOT, "node_modules"), join(tmp, "node_modules"));
			await writeFile(
				join(tmp, "runner/test/e2e-probe-x.test.ts"),
				`import { test } from "node:test";\ntest(${JSON.stringify(PROBES.runner)}, () => {});\n`,
			);
			await writeFile(
				join(tmp, "hub/test/probe-x.e2e.ts"),
				`import { test } from "node:test";\ntest(${JSON.stringify(PROBES.hub)}, () => {});\n`,
			);
			await writeFile(
				join(tmp, PROBE_MODULE),
				[
					'import assert from "node:assert/strict";',
					'import { test } from "node:test";',
					'import type { MainCtx } from "../fixtures/e2e-main.ts";',
					"export function register(ctx: MainCtx) {",
					`\ttest(${JSON.stringify(PROBES.module)}, () => {`,
					'\t\tassert.equal(ctx.device.runner("nova")?.runnerPub, ctx.runner.pub);',
					"\t});",
					"}",
					"",
				].join("\n"),
			);
			const copied = Object.fromEntries(
				[".fox/test-e2e", "runner/test/e2e-main.test.ts"].map((f) => [
					f,
					readFileSync(join(tmp, f), "utf8"),
				]),
			);
			const modules = readdirSync(join(tmp, "runner/test/e2e-main"))
				.filter((f) => f.endsWith(".ts"))
				.sort()
				.map((f) => `runner/test/e2e-main/${f}`);
			const r = await run("bash", [".fox/test-e2e"], {
				cwd: tmp,
				env: childTestEnv({ E2E_ONLY: ONLY }),
			});
			const out = `${r.stdout}\n${r.stderr}`;
			const ran = new Set(
				[...r.stdout.matchAll(/^\s*ok \d+ - (.*?)(?: # .*)?$/gm)].map((m) =>
					m[1].replace(/\\#/g, "#").replace(/\\\\/g, "\\"),
				),
			);
			return { out, code: r.code, ran, copied, modules };
		} finally {
			await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
		}
	})();
	return sharedRun;
};

test("a new runner/test/e2e-<x>.test.ts, hub/test/<x>.e2e.ts and runner/test/e2e-main/<x>.ts module run under test-e2e with test-e2e and e2e-main.test.ts unchanged [FOX-67 AC2]", {
	timeout: 600_000,
}, async () => {
	const { out, code, ran, copied } = await runShared();
	for (const [f, text] of Object.entries(copied))
		assert.equal(read(f), text, f);
	for (const name of Object.values(PROBES))
		assert.ok(ran.has(name), `${name}\n${out}`);
	assert.match(out, /^# fail 0$/m, out);
	assert.equal(code, 0, out);
});

test("E2E_ONLY=<part of a module's file name> runs the shell's set-up and that module only [FOX-67 AC4]", {
	timeout: 600_000,
}, async () => {
	const { out, code, ran, modules } = await runShared();
	assert.ok(modules.length > 2, "several modules");
	const only = modules.filter((f) => f.includes(ONLY));
	assert.deepEqual(
		only.filter((f) => f !== PROBE_MODULE).length,
		1,
		"one module of the repo named …slash…",
	);
	const setUp = namesIn(read("runner/test/e2e-main.test.ts"));
	assert.ok(setUp.length > 0);
	for (const n of setUp) assert.ok(ran.has(n), `set-up ran: ${n}`);
	const mine = [
		...namesIn(read(only.find((f) => f !== PROBE_MODULE) as string)),
		PROBES.module,
	];
	for (const n of mine) assert.ok(ran.has(n), `module ran: ${n}\n${out}`);
	for (const f of modules.filter((f) => !only.includes(f)))
		for (const n of namesIn(read(f)).filter((n) => !n.includes("${")))
			assert.ok(!ran.has(n), `${f} did not run: ${n}`);
	assert.match(out, /^# fail 0$/m, out);
	assert.equal(code, 0, out);
});

test("no e2e file or e2e-main module defines a helper runner/test/fixtures/ provides (git, gitRepo, waitFor, sleep, jwt, run …); they import it [FOX-67 AC5]", async () => {
	await assertNoOwnHelpers();
});

test("every test name in the repo's test files tags criteria only as [FOX-N ACn]: no bare [ACn], (#N ACn) or (FOX-N ACn) [FOX-67 AC7]", () => {
	const bad: string[] = [];
	for (const f of trackedTests())
		for (const n of namesIn(read(f), ["test", "btest", "it", "describe"])) {
			const rest = n.replace(/\[FOX-\d+ AC\d+\]/g, "");
			if (
				/\[[^\]]*\bAC\d+\b[^\]]*\]/.test(rest) ||
				/\([^()]*\bAC\d+\b[^()]*\)/.test(rest)
			)
				bad.push(`${f}: ${n}`);
		}
	assert.deepEqual(bad, []);
	// The tags are there to be counted: a good share of the tests carry one.
	const tagged = trackedTests().flatMap((f) =>
		namesIn(read(f)).filter((n) => /\[FOX-\d+ AC\d+\]/.test(n)),
	);
	assert.ok(tagged.length > 300, `${tagged.length} tagged tests`);
});
