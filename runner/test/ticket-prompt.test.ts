import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	fill,
	PHASES,
	TICKET_PLUGIN,
	ticketSessionPrompt,
	writeTicketPlugin,
} from "../src/ticket-prompt.ts";

test("fill puts each value in place and throws on a name with no value", () => {
	assert.equal(fill("a {{x}} b {{x}}", { x: "1" }), "a 1 b 1");
	assert.throws(() => fill("{{nope}}", {}), /no value for \{\{nope\}\}/);
});

test("art tickets get their own flow and none of the code rules; the others none of art's (FOX-176)", () => {
	const all = (kind: "art" | "feature") => {
		const p = ticketSessionPrompt(7, { kind, base: "main" }, "/p");
		return [p.skeleton, ...Object.values(p.phases)].join("\n");
	};
	const art = all("art");
	assert.match(art, /FOX_ART_DIR/);
	assert.match(art, /ticket blocker .*--image FILE/);
	assert.doesNotMatch(art, /ticket test e2e|review subagent/);
	const feature = all("feature");
	assert.doesNotMatch(feature, /FOX_ART_DIR|--image FILE/);
	for (const t of [art, feature]) assert.doesNotMatch(t, /^\[(art|code)\]/m);
});

test("every kind and weight: a short skeleton naming each phase, documents fully filled in", () => {
	for (const kind of ["feature", "bug", "refactor", "docs", "art"] as const)
		for (const weight of ["light", "heavy", undefined] as const) {
			const p = ticketSessionPrompt(7, { kind, weight, base: "main" }, "/p");
			assert.ok(p.skeleton.length <= 5000, `${kind}/${weight}`);
			for (const phase of PHASES) {
				assert.ok(p.skeleton.includes(`${TICKET_PLUGIN}:${phase}`));
				assert.ok(p.skeleton.includes(`/p/skills/${phase}/SKILL.md`));
				assert.match(p.phases[phase], new RegExp(`^---\\nname: ${phase}\\n`));
			}
			assert.ok(p.skeleton.includes(`${TICKET_PLUGIN}:onboarding`));
			assert.ok(p.skeleton.includes("/p/skills/onboarding/SKILL.md"));
			assert.match(p.onboarding, /^---\nname: onboarding\n/);
			for (const t of [p.skeleton, ...Object.values(p.phases), p.onboarding])
				assert.doesNotMatch(t, /\{\{|\}\}/);
		}
});

test("writeTicketPlugin writes the plugin and replaces what an earlier start left", async () => {
	const dir = join(await mkdtemp(join(tmpdir(), "fox-plugin-")), "plugin");
	try {
		await mkdir(join(dir, "skills", "old"), { recursive: true });
		await writeFile(join(dir, "skills", "old", "SKILL.md"), "stale");
		const skeleton = await writeTicketPlugin(dir, 7, {
			weight: "heavy",
			base: "dev",
		});
		assert.ok(skeleton.includes(dir));
		const manifest = JSON.parse(
			readFileSync(join(dir, ".claude-plugin", "plugin.json"), "utf8"),
		);
		assert.equal(manifest.name, TICKET_PLUGIN);
		assert.ok(!existsSync(join(dir, "skills", "old")), "stale skill gone");
		assert.match(
			readFileSync(join(dir, "skills", "review", "SKILL.md"), "utf8"),
			/effort high \(args "high dev\.\.\.HEAD"/,
		);
	} finally {
		await rm(join(dir, ".."), { recursive: true, force: true });
	}
});
