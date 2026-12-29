/**
 * FOX-85: hub/web/src uses the Lucide sprite, never Unicode icon characters
 * (`checkIconChars` in web-rules.ts). The sprite itself: icons.test.ts. Runs
 * only in .fox/test-e2e (a *.e2e.ts, not a hub unit test).
 */
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkIconChars } from "./web-rules.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

async function withTmp(f: (dir: string) => Promise<void>) {
	const dir = await mkdtemp(join(tmpdir(), "fox-icons-"));
	try {
		await f(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const ICON_CHARS = [
	"‹",
	"›",
	"✕",
	"×",
	"▾",
	"▴",
	"✓",
	"✔",
	"✖",
	"✗",
	"▸",
	"▹",
	"◂",
	"▼",
	"▲",
	"▶",
	"◀",
];

test("checkIconChars: hub/web/src has no Unicode icon characters; one put in code or a comment fails, naming the file and the character [FOX-85 AC7]", async () => {
	assert.deepEqual(await checkIconChars(ROOT), []);
	await withTmp(async (dir) => {
		await cp(join(ROOT, "hub/web/src"), join(dir, "hub/web/src"), {
			recursive: true,
		});
		await writeFile(
			join(dir, "hub/web/src/zz-icon.ts"),
			'export const back = "‹ 清單";\n',
		);
		const one = await checkIconChars(dir);
		assert.equal(one.length, 1, one.join("\n"));
		assert.match(one[0], /zz-icon\.ts/);
		assert.match(one[0], /‹/);
		for (const ch of ICON_CHARS) {
			await writeFile(
				join(dir, "hub/web/src/zz-icon.ts"),
				`// a comment with ${ch} in it\nexport const n = 1;\n`,
			);
			const p = await checkIconChars(dir);
			assert.equal(p.length, 1, `${ch}: ${p.join("\n")}`);
			assert.ok(p[0].includes("zz-icon.ts"), `${ch}: names the file`);
			assert.ok(p[0].includes(ch), `${ch}: names the character`);
		}
		// Two in a nested file: one problem each.
		await rm(join(dir, "hub/web/src/zz-icon.ts"));
		await writeFile(
			join(dir, "hub/web/src/tag.ts"),
			`${await readFile(join(ROOT, "hub/web/src/tag.ts"), "utf8")}\nconst a = "×";\nconst b = "▾";\n`,
		);
		const two = await checkIconChars(dir);
		assert.equal(two.length, 2, two.join("\n"));
		assert.ok(two.every((p) => p.includes("tag.ts")));
	});
});
