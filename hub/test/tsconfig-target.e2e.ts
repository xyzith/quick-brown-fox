/**
 * FOX-63: the front end compiles for ESNext (the latest Chrome), the Node side
 * type-checks against ES2024 (Node 22). Only .fox/test-e2e runs it.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const BASE = join(ROOT, "tsconfig.base.json");
const WEB = join(ROOT, "hub/tsconfig.web.json");

const options = async (file: string) =>
	JSON.parse(await readFile(file, "utf8")).compilerOptions as {
		target: string;
		lib: string[];
	};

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
