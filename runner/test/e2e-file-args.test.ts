/**
 * FOX-72: the repo's real `.fox/test-e2e` takes file arguments: with
 * some it runs only those, with none every file it finds. Run on a copy of
 * the script in a tiny temp tree (its own e2e files are one-line node:test
 * files), never on the repo's real suite.
 */
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { childTestEnv, run } from "./fixtures/util.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

/** e2e files of the temp tree → how many passing tests each declares. */
const FILES: Record<string, number> = {
	"runner/test/e2e-one.test.ts": 1,
	"runner/test/e2e-two.test.ts": 2,
	"hub/test/three.e2e.ts": 3,
};

test("the real .fox/test-e2e given file arguments runs only those files, and given none runs every file it lists [FOX-72 AC1] [FOX-72 AC2]", {
	timeout: 300_000,
}, async () => {
	const tmp = await mkdtemp(join(tmpdir(), "fox-fox72-args-"));
	try {
		await mkdir(join(tmp, ".fox"));
		for (const f of ["test-e2e", "run-e2e.mjs"])
			await cp(join(ROOT, ".fox", f), join(tmp, ".fox", f));
		await symlink(join(ROOT, "node_modules"), join(tmp, "node_modules"));
		for (const [f, n] of Object.entries(FILES)) {
			await mkdir(join(tmp, dirname(f)), { recursive: true });
			const tests = Array.from(
				{ length: n },
				(_, i) => `test(${JSON.stringify(`${f} case ${i + 1}`)}, () => {});`,
			);
			await writeFile(
				join(tmp, f),
				['import { test } from "node:test";', ...tests, ""].join("\n"),
			);
		}
		const e2e = async (...args: string[]) => {
			const r = await run("bash", [".fox/test-e2e", ...args], {
				cwd: tmp,
				env: childTestEnv(),
			});
			assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
			const ran = [...r.stdout.matchAll(/^\s*ok \d+ - (\S+) case \d+$/gm)].map(
				(m) => m[1],
			);
			return { out: r.stdout, files: [...new Set(ran)].sort() };
		};

		const listed = (
			await run("bash", [".fox/test-e2e", "--list"], {
				cwd: tmp,
				env: childTestEnv(),
			})
		).stdout
			.split("\n")
			.filter(Boolean)
			.sort();
		assert.deepEqual(listed, Object.keys(FILES).sort());

		const two = await e2e("runner/test/e2e-two.test.ts");
		assert.deepEqual(two.files, ["runner/test/e2e-two.test.ts"]);
		assert.match(two.out, /^# pass 2$/m);

		const pair = await e2e(
			"runner/test/e2e-one.test.ts",
			"hub/test/three.e2e.ts",
		);
		assert.deepEqual(pair.files, [
			"hub/test/three.e2e.ts",
			"runner/test/e2e-one.test.ts",
		]);
		assert.match(pair.out, /^# pass 4$/m);

		const all = await e2e();
		assert.deepEqual(all.files, Object.keys(FILES).sort());
		assert.match(all.out, /^# pass 6$/m);
	} finally {
		await rm(tmp, { recursive: true, force: true });
	}
});
