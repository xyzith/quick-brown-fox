/**
 * FOX-85: the committed sprite hub/web/assets/icons.svg is exactly what
 * hub/scripts/icons.ts builds from hub/web/icons.txt (list changed without
 * regenerating, or the sprite edited by hand, fails here).
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parseList, renderSprite } from "../scripts/icons.ts";

const read = (p: string) => readFile(new URL(p, import.meta.url), "utf8");

test("icons.svg matches icons.txt (run npx tsx hub/scripts/icons.ts after changing the list)", async () => {
	const list = parseList(await read("../web/icons.txt"));
	assert.equal(await read("../web/assets/icons.svg"), renderSprite(list));
});

test("parseList skips blanks and comments and refuses a line without lucide:", () => {
	assert.deepEqual(parseList("# c\n\nlucide:x\n  lucide:check  \n"), [
		"x",
		"check",
	]);
	assert.throws(() => parseList("mdi:x"), /line 1/);
});
