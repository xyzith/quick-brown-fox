/**
 * FOX-63: the front end compiles for ESNext (the latest Chrome) and keeps
 * its syntax; the Node side type-checks against ES2024 (Node 22). Not a
 * *.test.ts: its tsc runs are heavy, so only .fox/test-e2e runs it.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const BASE = join(ROOT, "tsconfig.base.json");
const WEB = join(ROOT, "hub/tsconfig.web.json");
const TSC = join(ROOT, "node_modules/.bin/tsc");

const options = async (file: string) =>
	JSON.parse(await readFile(file, "utf8")).compilerOptions as {
		target: string;
		lib: string[];
	};

/** tsc -p over `src` as a.ts with a config extending `config`: exit code, output and the emitted a.js. */
async function compile(config: string, src: string) {
	const dir = await mkdtemp(join(tmpdir(), "fox-tsconfig-"));
	try {
		await writeFile(join(dir, "a.ts"), src);
		await writeFile(
			join(dir, "tsconfig.json"),
			JSON.stringify({
				extends: config,
				compilerOptions: {
					rootDir: dir,
					outDir: join(dir, "out"),
					// The config's own `types` (node on the Node side), found from here.
					typeRoots: [join(ROOT, "node_modules/@types")],
				},
				include: [join(dir, "a.ts")],
			}),
		);
		const r = await run(TSC, ["-p", join(dir, "tsconfig.json")]).then(
			(o) => ({ code: 0, out: o.stdout + o.stderr }),
			(e: {
				code?: number | string;
				message?: string;
				stdout?: string;
				stderr?: string;
			}) => {
				// A string code (ENOENT…) means tsc never ran: not a type error.
				if (typeof e.code !== "number") throw new Error(`tsc: ${e.message}`);
				return { code: e.code, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
			},
		);
		const js = await readFile(join(dir, "out/a.js"), "utf8").catch(() => "");
		return { ...r, js };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("tsconfig.web.json targets ESNext with the ESNext lib; tsconfig.base.json targets ES2024 with the ES2024 lib (DOM types kept on both) [FOX-63 AC2]", async () => {
	const web = await options(WEB);
	assert.equal(web.target, "ESNext");
	assert.deepEqual(
		web.lib.filter((l) => !l.startsWith("DOM")),
		["ESNext"],
	);
	const base = await options(BASE);
	assert.equal(base.target, "ES2024");
	// DOM stays: it was in the implicit default lib before, and shared
	// (WebCrypto types) and the runner's page.evaluate tests use it.
	assert.deepEqual(
		base.lib.filter((l) => !l.startsWith("DOM")),
		["ES2024"],
	);
});

test("the front-end build keeps new syntax as written (private fields, ?., ??, using) and RegExp.escape type-checks; under the Node config RegExp.escape does not [FOX-63 AC2]", {
	timeout: 120_000,
}, async () => {
	const src = [
		"export class A { #n = 1; static #k?: { v?: number }; get n() { return this.#n ?? A.#k?.v; } }",
		'export function f() { using r = { [Symbol.dispose]() {} }; void r; return RegExp.escape("a.b"); }',
		"",
	].join("\n");
	const web = await compile(WEB, src);
	assert.equal(web.code, 0, web.out);
	for (const kept of [
		"#n = 1",
		"this.#n ?? A.#k?.v",
		"using r =",
		"RegExp.escape(",
	])
		assert.ok(web.js.includes(kept), `kept as written: ${kept}\n${web.js}`);

	const node = await compile(BASE, src);
	assert.notEqual(node.code, 0, "RegExp.escape must not type-check for Node");
	assert.match(node.out, /'escape' does not exist/);
});
