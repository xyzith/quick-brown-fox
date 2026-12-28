import assert from "node:assert/strict";
import { test } from "node:test";
import { repoHue, repoShort } from "../web/src/ticket-util.ts";

test("repoShort: each part's first letter, or the first three letters of a single part (FOX-239)", () => {
	for (const [name, short] of [
		["kibble", "KIB"],
		["eel-atlas", "EA"],
		["eel-docs-reef", "EDR"],
		["my_app.web", "MAW"],
		["ab", "AB"],
		["tail-", "TAI"],
	])
		assert.equal(repoShort(name), short, name);
});

test("repoHue: every listed repo its own hue, none off the list (FOX-239)", () => {
	const repos = Array.from({ length: 12 }, (_, i) => ({
		name: `repo-${i}`,
		path: `work/repo-${i}`,
	}));
	const hues = repos.map((r) => repoHue(r.name, repos));
	assert.equal(new Set(hues).size, repos.length);
	assert.ok(hues.every((h) => h !== undefined && h >= 0 && h < 360));
	assert.equal(repoHue("gone", repos), undefined);
});
