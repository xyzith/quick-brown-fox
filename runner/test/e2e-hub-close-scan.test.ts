/**
 * FOX-82, the test code's half: every test that starts a hub app stops it
 * with the close() the app returns. A static scan of the repo's files.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
const SELF = "runner/test/e2e-hub-close-scan.test.ts";

/** Every .ts under runner/test and hub/test, repo-relative. */
const testSources = (): string[] => {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
			const p = `${dir}/${e.name}`;
			if (e.isDirectory()) {
				if (e.name !== "node_modules") walk(p);
			} else if (/\.(ts|mts)$/.test(e.name) && !e.name.endsWith(".d.mts"))
				out.push(p);
		}
	};
	walk("runner/test");
	walk("hub/test");
	return out.sort();
};

const IMPORT = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
/** The names a file imports (not as a type) from a path matching `from`. */
const importsFrom = (text: string, from: RegExp): string[] =>
	[...text.matchAll(IMPORT)]
		.filter((m) => from.test(m[2]) && !/^\s*import\s+type\b/.test(m[0]))
		.flatMap((m) =>
			m[1]
				.split(",")
				.map((s) => s.trim())
				.filter((s) => s && !s.startsWith("type "))
				.map((s) => s.split(/\s+as\s+/).pop() as string),
		);

const APP_PATH = /(^|\/)hub\/src\/app\.ts$|^\.\.?\/(\.\.\/)*src\/app\.ts$/;
const HUB_FIXTURE = /(^|\/)fixtures\/hub\.ts$|^\.\/hub\.ts$/;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const closes = (name: string) =>
	new RegExp(`\\b${esc(name)}\\s*\\??\\.\\s*close\\s*\\(`);
const madeCloses = /\bmade\s*\??\.\s*close\s*\(/;
/** `NAME = createApp(` / `NAME = await startHub(` (also `const` / `let`). */
const boundTo = (text: string, fn: string): string[] =>
	[
		...text.matchAll(
			new RegExp(
				`\\b([A-Za-z_$][\\w$]*)\\s*=\\s*(?:await\\s+)?${fn}\\s*\\(`,
				"g",
			),
		),
	].map((m) => m[1]);

/**
 * The test files that start a hub app: they import createApp from
 * hub/src/app.ts or startHub from runner/test/fixtures/hub.ts (the fixture
 * itself, which only starts one, left out).
 */
function hubCallers() {
	const direct: string[] = [];
	const viaFixture: string[] = [];
	for (const f of testSources()) {
		if (f === "runner/test/fixtures/hub.ts" || f === SELF) continue;
		const text = read(f);
		if (
			importsFrom(text, APP_PATH).includes("createApp") &&
			/\bcreateApp\s*\(/.test(text)
		)
			direct.push(f);
		else if (
			importsFrom(text, HUB_FIXTURE).includes("startHub") &&
			/\bstartHub\s*\(/.test(text)
		)
			viaFixture.push(f);
	}
	return { direct, viaFixture };
}

describe("FOX-82 in the test code", () => {
	test("every test file that starts a hub app (createApp directly or through startHub) calls the close() it returns when it stops the hub, and e2e-daily no longer stops daily or the scheduler itself [FOX-82 AC4]", () => {
		const { direct, viaFixture } = hubCallers();
		const all = [...direct, ...viaFixture];
		// The detector itself: it must find the known callers.
		assert.ok(all.length >= 20, `found only ${all.length}: ${all}`);
		for (const f of [
			"hub/test/access.test.ts",
			"hub/test/tickets-api.test.ts",
			"hub/test/web.test.ts",
			"runner/test/e2e-daily.test.ts",
			"runner/test/e2e-main.test.ts",
			"runner/test/fixtures/finish-world.ts",
		])
			assert.ok(all.includes(f), `${f} is found as a caller`);
		assert.ok(
			!all.includes("runner/test/e2e-migrations.test.ts"),
			"a startHub in a child script's text is no caller",
		);

		const fixtureHubCloses = madeCloses.test(
			read("runner/test/fixtures/hub.ts"),
		);
		const missing: string[] = [];
		for (const f of direct) {
			const text = read(f);
			// Each createApp result kept under a name that is closed.
			const calls = [...text.matchAll(/\bcreateApp\s*\(/g)].length;
			const names = boundTo(text, "createApp");
			const closed = names.filter((n) => closes(n).test(text));
			if (closed.length < calls)
				missing.push(
					`${f}: ${calls} createApp call(s), closed: [${closed}] of bound [${names}]`,
				);
		}
		for (const f of viaFixture) {
			const text = read(f);
			const ok =
				madeCloses.test(text) ||
				(fixtureHubCloses &&
					boundTo(text, "startHub").some((n) => closes(n).test(text)));
			if (!ok) missing.push(`${f}: no made.close() for its startHub hub`);
		}
		assert.deepEqual(missing, []);

		const daily = read("runner/test/e2e-daily.test.ts");
		assert.doesNotMatch(daily, /\.daily\s*\??\.\s*stop\s*\(/);
		assert.doesNotMatch(daily, /\.scheduler\s*\??\.\s*close\s*\(/);
	});
});
