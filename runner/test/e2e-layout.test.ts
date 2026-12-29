/** FOX-63: scrollbars are hidden by scrollbar-width alone, no vendor prefix. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("app.css has no ::-webkit-scrollbar and hides scrollbars with scrollbar-width: none [FOX-63 AC3]", async () => {
	const css = await readFile(
		new URL("../../hub/web/assets/app.css", import.meta.url),
		"utf8",
	);
	assert.doesNotMatch(css, /::-webkit-scrollbar/);
	assert.match(css, /^\* \{[^}]*scrollbar-width: none/m);
});
