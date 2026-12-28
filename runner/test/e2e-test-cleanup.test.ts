/**
 * FOX-80: small clean-ups after FOX-67. e2e-main leaves no hub.db temp dir
 * behind, the missing-test-script error names the real ticket in its tag
 * example, the ticket prompt's rule for new e2e tests names no repo's
 * paths, and the tidied tests keep their tags.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { managerPrompt, workerTicketPrompt } from "../src/manager.ts";
import { runTests } from "../src/ticket-run.ts";
import { ticketPromptText } from "./fixtures/phase-docs.ts";
import { childTestEnv, run } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

test("e2e-main removes its fox-e2e-db-* temp dir once after() is done [FOX-80 AC1]", {
	timeout: 600_000,
}, async () => {
	// A private TMPDIR: other runs on this machine may make their own
	// fox-e2e-db-* dirs meanwhile; only this child's count.
	const priv = await mkdtemp(join(tmpdir(), "fox-fox80-tmp-"));
	try {
		const r = await run(
			"npx",
			[
				"tsx",
				"--test",
				"--test-reporter=tap",
				"--test-timeout=300000",
				"test/e2e-main.test.ts",
			],
			{
				cwd: join(ROOT, "runner"),
				// No module matches: only the shell's set-up runs.
				env: childTestEnv({ TMPDIR: priv, E2E_ONLY: "no-such-module-fox80" }),
			},
		);
		assert.match(r.stdout, /^# fail 0$/m, `${r.stdout}\n${r.stderr}`);
		assert.match(r.stdout, /^# pass [1-9]/m, "the set-up ran");
		const left = readdirSync(priv).filter((f) => f.startsWith("fox-e2e-db-"));
		assert.deepEqual(left, [], "no fox-e2e-db-* dir left behind");
	} finally {
		await rm(priv, { recursive: true, force: true, maxRetries: 5 });
	}
});

test("ticket test e2e in a repo without .fox/test-e2e: the error's tag example names the running ticket's number, no <ticket> [FOX-80 AC2]", async () => {
	const repo = await mkdtemp(join(tmpdir(), "fox-fox80-repo-"));
	try {
		execFileSync("git", ["-C", repo, "init", "-q"]);
		for (const n of [81, 7]) {
			const err = await runTests(repo, "e2e", n).then(
				() => assert.fail("runTests should refuse"),
				(e: Error) => e,
			);
			assert.match(err.message, /no \.fox\/test-e2e/);
			assert.ok(
				err.message.includes(`[FOX-${n} AC1]`),
				`tag example names FOX-${n}: ${err.message}`,
			);
			assert.ok(!err.message.includes("<ticket>"), err.message);
		}
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});

test("the ticket prompt still puts new e2e tests in new files but names no Quick Brown Fox paths (runner/test/e2e-main …) [FOX-80 AC3]", () => {
	const prompts = {
		lead: ticketPromptText(81),
		worker: workerTicketPrompt(81),
		manager: managerPrompt("/srv/other-repo", 81),
	};
	for (const [who, p] of Object.entries(prompts)) {
		assert.match(
			p,
			/new e2e tests go in new files/i,
			`${who}: new e2e tests in new files`,
		);
		for (const path of [
			"runner/test/e2e-main",
			"runner/test/e2e-",
			"runner/test/fixtures",
			"e2e-main",
			"register(ctx)",
		])
			assert.ok(!p.includes(path), `${who} prompt names ${path}`);
	}
});

test("10-scheduler's quota test has no dead `p` branches and web-rules-repo's name no longer says the lists match the code; their tags stay [FOX-80 AC4]", () => {
	const sched = read("runner/test/e2e-main/10-scheduler.ts");
	const name =
		'test("utilization over the threshold (5h ≥ 0.8 or 7d ≥ 0.9): no auto-start, the web shows 額度暫停，HH:MM 重置; it starts after resetsAt [FOX-4 AC10]"';
	const start = sched.indexOf(name);
	assert.ok(
		start >= 0,
		"the FOX-4 AC10 quota test is still there, tag and all",
	);
	const next = sched.indexOf("\n\t\ttest(", start + name.length);
	const body = sched.slice(start, next < 0 ? undefined : next);
	assert.doesNotMatch(body, /\bp \?/, "no `p ? … : …` on page()");
	assert.doesNotMatch(body, /if \(p\)/, "no `if (p)` on page()");
	assert.match(sched, /\[FOX-4 AC10\]/);

	const rules = read("hub/test/web-rules-repo.e2e.ts");
	const names = [...rules.matchAll(/\btest\(\s*"([^"]*)"/g)].map((m) => m[1]);
	assert.equal(names.length, 1);
	for (const tag of ["[FOX-51 AC7]", "[FOX-63 AC4]", "[FOX-58 AC7]"])
		assert.ok(names[0].includes(tag), `keeps ${tag}`);
	assert.ok(
		!/the lists match the code/i.test(names[0]),
		`name still says the lists match the code: ${names[0]}`,
	);
	assert.ok(
		!/the lists match the code/i.test(rules),
		"nor does a comment in web-rules-repo.e2e.ts",
	);
});
