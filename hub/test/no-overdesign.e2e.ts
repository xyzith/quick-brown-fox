/**
 * FOX-123: the 「不過度設計」 rule in AGENTS.md and the planner prompt.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { plannerPrompt } from "../../runner/src/manager.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const LATEST = "## Coding 規則：只支援最新環境";
const HEADING = "## Coding 規則：不過度設計";

/** The `## ` headings of AGENTS.md, each with its body up to the next one. */
function sections(): { heading: string; body: string }[] {
	const md = readFileSync(`${ROOT}AGENTS.md`, "utf8");
	return md
		.split(/^(?=## )/m)
		.filter((s) => s.startsWith("## "))
		.map((s) => {
			const nl = s.indexOf("\n");
			return { heading: s.slice(0, nl).trim(), body: s.slice(nl + 1) };
		});
}

function section(): string {
	const all = sections();
	const i = all.findIndex((s) => s.heading === LATEST);
	assert.ok(i >= 0, `AGENTS.md has no "${LATEST}" section`);
	assert.equal(
		all[i + 1]?.heading,
		HEADING,
		`the section after "${LATEST}" should be "${HEADING}"`,
	);
	return all[i + 1].body;
}

test("AGENTS.md has 不過度設計 right after 只支援最新環境, with its four points [FOX-123 AC1]", () => {
	const body = section();
	// Rare edge cases just throw.
	assert.match(body, /罕見/);
	assert.match(body, /丟錯/);
	// No transition-period compatibility.
	assert.match(body, /過渡/);
	// No premature abstraction or unused extension points.
	assert.match(body, /抽象/);
	assert.match(body, /擴充點/);
	// When unsure: default to not handling, and record it.
	assert.match(body, /預設不處理/);
	assert.match(body, /review summary|followup/);
});

test("the 不過度設計 section names its three exceptions [FOX-123 AC2]", () => {
	const body = section();
	// Data loss or corruption is still handled.
	assert.match(body, /資料/);
	assert.match(body, /遺失|弄壞/);
	// One-time migrations follow the migrations rule.
	assert.ok(
		body.includes(".claude/rules/migrations.md"),
		"section should point to .claude/rules/migrations.md",
	);
	// Auth, security and personal-data rules are not relaxed.
	assert.match(body, /Auth/);
	assert.match(body, /安全/);
	assert.match(body, /個資/);
});

test("plannerPrompt keeps rare edge cases and transition states out of the spec and questions [FOX-123 AC3]", () => {
	const prompt = plannerPrompt("/srv/repo");
	const line = prompt
		.split("\n")
		.find((l) => /rare/i.test(l) && /edge case/i.test(l));
	assert.ok(line, "planner prompt has no line about rare edge cases");
	assert.match(line, /transition/i);
	assert.match(line, /story/);
	assert.match(line, /criteria/);
	assert.match(line, /Open questions/);
	assert.match(line, /ask/i);
	assert.match(line, /data/i);
});

test("doc-check and typecheck pass from the repo root [FOX-123 AC4]", () => {
	const doc = spawnSync(
		process.execPath,
		[".claude/scripts/check/doc-check/check.mjs"],
		{ cwd: ROOT, encoding: "utf8", timeout: 120_000 },
	);
	assert.equal(doc.status, 0, `doc-check failed:\n${doc.stdout}${doc.stderr}`);
	const tc = spawnSync("npm", ["run", "typecheck"], {
		cwd: ROOT,
		encoding: "utf8",
		timeout: 600_000,
	});
	assert.equal(tc.status, 0, `typecheck failed:\n${tc.stdout}${tc.stderr}`);
});
