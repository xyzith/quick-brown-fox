/**
 * FOX-79: the e2e shell's loose ends after FOX-67. test-e2e keeps the
 * caller's locale and refuses an empty file list, e2e-main.test.ts names a
 * file in e2e-main/ that is not a module, the fixtures-helper check counts
 * only functions, the duplicated set-up lives in runner/test/fixtures/, and
 * e2e-test-files.test.ts launches the e2e-main shell once.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { appendFile, cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { childTestEnv, git, repoFiles, run } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const source = (file: string) => readFileSync(join(ROOT, file), "utf8");

const isE2e = (f: string) =>
	/^runner\/test\/e2e[^/]*\.test\.ts$/.test(f) ||
	/^hub\/test\/[^/]+\.e2e\.ts$/.test(f) ||
	/^runner\/test\/e2e-main\//.test(f);

/**
 * A copy of the repo's files in a temp dir, `keep` deciding which, with the
 * real node_modules linked in. `asGit` makes it a git repo with one commit
 * (e2e-test-files.test.ts reads git at load).
 */
async function repoCopy(
	prefix: string,
	keep: (f: string) => boolean,
	asGit = false,
) {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	for (const f of repoFiles(ROOT).filter(keep)) {
		await mkdir(join(dir, f, ".."), { recursive: true });
		await cp(join(ROOT, f), join(dir, f));
	}
	await symlink(join(ROOT, "node_modules"), join(dir, "node_modules"));
	if (asGit) {
		git(dir, "init", "-q", "-b", "main");
		writeFileSync(join(dir, ".git/info/exclude"), "node_modules\n");
		git(dir, "add", "-A");
		git(dir, "commit", "-qm", "copy");
	}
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

const PROBE_LOCALE = (name: string) =>
	[
		'import { writeFileSync } from "node:fs";',
		'import { test } from "node:test";',
		`test("FOX-79 probe ${name}", () => {`,
		"\twriteFileSync(",
		`\t\tnew URL("../../seen-${name}.json", import.meta.url),`,
		"\t\tJSON.stringify({ LC_ALL: process.env.LC_ALL ?? null, LANG: process.env.LANG ?? null }),",
		"\t);",
		"});",
		"",
	].join("\n");

test("test-e2e runs the tests in the caller's locale (LC_ALL / LANG unchanged) and --list still prints each glob's files in C byte order [FOX-79 AC1]", {
	timeout: 120_000,
}, async () => {
	const dir = await repoCopy("fox-fox79-ac1-", minimal);
	try {
		await mkdir(join(dir, "runner/test"), { recursive: true });
		await mkdir(join(dir, "hub/test"), { recursive: true });
		// Byte order: '-' < 'B' < '_' < 'a'; a locale order would differ.
		const runnerFiles = [
			"runner/test/e2e-B.test.ts",
			"runner/test/e2e_c.test.ts",
			"runner/test/e2e-a.test.ts",
		];
		const hubFiles = ["hub/test/a.e2e.ts", "hub/test/Z.e2e.ts"];
		writeFileSync(join(dir, runnerFiles[0]), PROBE_LOCALE("runner"));
		writeFileSync(
			join(dir, runnerFiles[1]),
			'import { test } from "node:test";\ntest("FOX-79 probe c", () => {});\n',
		);
		writeFileSync(
			join(dir, runnerFiles[2]),
			'import { test } from "node:test";\ntest("FOX-79 probe a", () => {});\n',
		);
		writeFileSync(join(dir, hubFiles[0]), PROBE_LOCALE("hub"));
		writeFileSync(
			join(dir, hubFiles[1]),
			'import { test } from "node:test";\ntest("FOX-79 probe Z", () => {});\n',
		);
		const bytes = (a: string, b: string) =>
			Buffer.compare(Buffer.from(a), Buffer.from(b));
		const want = [
			...[...runnerFiles].sort(bytes),
			...[...hubFiles].sort(bytes),
		];

		const cases: NodeJS.ProcessEnv[] = [
			{ LC_ALL: "C.UTF-8", LANG: "C.UTF-8" },
			{ LANG: "C.UTF-8" },
		];
		for (const env of cases) {
			const list = await testE2e(dir, env, "--list");
			assert.equal(list.code, 0, list.stderr);
			assert.deepEqual(list.stdout.trim().split("\n"), want, "C order");

			for (const n of ["runner", "hub"])
				await rm(join(dir, `seen-${n}.json`), { force: true });
			const r = await testE2e(dir, childTestEnv(env));
			assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
			for (const n of ["runner", "hub"]) {
				const seen = JSON.parse(
					readFileSync(join(dir, `seen-${n}.json`), "utf8"),
				);
				assert.deepEqual(
					seen,
					{ LC_ALL: env.LC_ALL ?? null, LANG: env.LANG ?? null },
					`${n} test saw the caller's locale (${JSON.stringify(env)})`,
				);
			}
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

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

test("e2e-test-files' fixtures-helper check ignores a non-function fixtures export (tmp) an e2e file also declares, and still fails on an e2e file's own waitFor or sleep [FOX-79 AC4]", {
	timeout: 300_000,
}, async () => {
	// Some unchanged e2e file has a top-level tmp of its own.
	const withTmp = readdirSync(join(ROOT, "runner/test")).filter(
		(f) =>
			/^e2e[^/]*\.test\.ts$/.test(f) &&
			/^(?:let|const) tmp\b/m.test(source(`runner/test/${f}`)),
	);
	assert.ok(withTmp.length > 0, "an e2e file declares its own tmp");

	const dir = await repoCopy("fox-fox79-ac4-", () => true, true);
	try {
		const TAG = "[FOX-67 AC5]";
		const check = () =>
			run(
				"npx",
				[
					"tsx",
					"--test",
					"--test-reporter=tap",
					"--test-name-pattern=\\[FOX-67 AC5\\]",
					"test/e2e-test-files.test.ts",
				],
				{ cwd: join(dir, "runner"), env: childTestEnv() },
			);
		const verdict = async () => {
			const r = await check();
			const ok = tapLines(r.stdout, TAG, "ok").length;
			const bad = tapLines(r.stdout, TAG, "not ok").length;
			assert.equal(ok + bad, 1, `the check ran once\n${r.stdout}\n${r.stderr}`);
			return { passed: ok === 1, out: r.stdout };
		};

		assert.equal((await verdict()).passed, true, "baseline passes");

		writeFileSync(
			join(dir, "runner/test/fixtures/fox79-probe-value.ts"),
			'export const tmp = "x";\nexport type Probe = { a: string };\n',
		);
		const value = await verdict();
		assert.equal(
			value.passed,
			true,
			`a non-function export is not a helper:\n${value.out}`,
		);

		for (const [name, def] of [
			["waitFor", "async function waitFor() {}"],
			["sleep", "const sleep = (ms: number) => ms;"],
		]) {
			const own = join(dir, "runner/test/e2e-fox79-own-helper.test.ts");
			writeFileSync(own, `${def}\nexport {};\n`);
			const r = await verdict();
			assert.equal(r.passed, false, `own ${name} still fails the check`);
			assert.match(r.out, new RegExp(`e2e-fox79-own-helper.test.ts: ${name}`));
			await rm(own);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

const FOX79_OWN = ["runner/test/e2e-shell-tidy.test.ts"];
const e2eSources = () => [
	...readdirSync(join(ROOT, "runner/test"))
		.filter((f) => /^e2e[^/]*\.test\.ts$/.test(f))
		.map((f) => `runner/test/${f}`)
		.filter((f) => !FOX79_OWN.includes(f)),
	...readdirSync(join(ROOT, "runner/test/e2e-main"))
		.filter((f) => f.endsWith(".ts"))
		.map((f) => `runner/test/e2e-main/${f}`),
];

test("connectDevice, restartTo, the hub's createApp set-up, the CLI-running helper and the session-init wait are defined only in runner/test/fixtures/ [FOX-79 AC5]", () => {
	const fixtures = readdirSync(join(ROOT, "runner/test/fixtures"))
		.filter((f) => /\.(ts|mts)$/.test(f) && !f.endsWith(".d.mts"))
		.map((f) => `runner/test/fixtures/${f}`);
	const defines = (name: string) =>
		new RegExp(
			`^\\s*(?:export )?(?:async )?(?:function\\*? ${name}\\b|(?:const|let|var) ${name}\\s*[=:])`,
			"m",
		);
	const inFixtures = (re: RegExp) => fixtures.filter((f) => re.test(source(f)));
	const outside: string[] = [];
	for (const f of e2eSources()) {
		const text = source(f);
		for (const name of ["connectDevice", "restartTo", "runCli"])
			if (defines(name).test(text)) outside.push(`${f}: defines ${name}`);
		if (/\bcreateApp\s*\(\s*\{/.test(text))
			outside.push(`${f}: calls createApp({…})`);
		if (/\.events\[0\]\?\.event\b/.test(text))
			outside.push(`${f}: waits for a session's init itself`);
	}
	assert.deepEqual(outside, []);

	for (const name of ["connectDevice", "restartTo"])
		assert.equal(inFixtures(defines(name)).length, 1, `fixtures: ${name}`);
	const cli = [...inFixtures(defines("runCli")), ...inFixtures(defines("run"))];
	assert.equal(cli.length, 1, `one CLI-running helper: ${cli}`);
	assert.ok(
		inFixtures(/\bcreateApp\s*\(\s*\{/).length >= 1,
		"fixtures set up the hub app",
	);
});

test("running e2e-test-files.test.ts launches the e2e-main shell once, and what FOX-67 AC2 and AC4 check still passes [FOX-79 AC6]", {
	timeout: 1_200_000,
}, async () => {
	const dir = await repoCopy("fox-fox79-ac6-", () => true);
	const log = join(dir, "..", `${dir.split("/").pop()}-launches.log`);
	try {
		// Every start of the shell (in this copy or the copies it makes) notes itself.
		const shell = join(dir, "runner/test/e2e-main.test.ts");
		const text = readFileSync(shell, "utf8");
		writeFileSync(
			shell,
			`import { appendFileSync as fox79Note } from "node:fs";\nif (process.env.FOX79_LAUNCH_LOG) fox79Note(process.env.FOX79_LAUNCH_LOG, \`\${process.pid} \${process.env.E2E_ONLY ?? "-"}\\n\`);\n${text}`,
		);
		git(dir, "init", "-q", "-b", "main");
		writeFileSync(join(dir, ".git/info/exclude"), "node_modules\n");
		git(dir, "add", "-A");
		git(dir, "commit", "-qm", "copy");
		await appendFile(log, "");

		const r = await run(
			"npx",
			[
				"tsx",
				"--test",
				"--test-reporter=tap",
				"--test-timeout=900000",
				"--test-name-pattern=\\[FOX-67 AC[24]\\]",
				"test/e2e-test-files.test.ts",
			],
			{
				cwd: join(dir, "runner"),
				env: childTestEnv({ FOX79_LAUNCH_LOG: log }),
			},
		);
		for (const tag of ["[FOX-67 AC2]", "[FOX-67 AC4]"]) {
			assert.ok(
				tapLines(r.stdout, tag, "ok").length >= 1,
				`${tag} passes\n${r.stdout}\n${r.stderr}`,
			);
			assert.deepEqual(tapLines(r.stdout, tag, "not ok"), [], tag);
		}
		const launches = readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean);
		assert.equal(
			launches.length,
			1,
			`e2e-main shell launches (pid E2E_ONLY):\n${launches.join("\n")}`,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
		await rm(log, { force: true });
	}
});
