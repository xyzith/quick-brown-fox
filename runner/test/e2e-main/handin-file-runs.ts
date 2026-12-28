/**
 * FOX-124: a feature or bug ticket's session develops and hands in on
 * `ticket test e2e --file` runs only (its own e2e files and related ones,
 * all passing after the last code change); the full e2e is the daily full
 * test's. Since FOX-191 a refactor ticket does the same, with no run
 * before its change. A module of e2e-main.test.ts (FOX-67). Helpers:
 * fixtures/ticket-kind.ts.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { ticketPromptOf } from "../fixtures/phase-docs.ts";
import { kindDraft, kindOf, startKindTicket } from "../fixtures/ticket-kind.ts";
import { git, gitRepo, runnerCli, waitFor } from "../fixtures/util.ts";

/** Pieces of a prompt: each line, and each line cut at `. ` and `; `. */
const sentencesOf = (prompt: string) =>
	prompt
		.split("\n")
		.flatMap((l) => l.split(/(?<=[.;])\s+/))
		.filter(Boolean);

/** Lines of `prompt` that match every one of `res`. */
const linesMatching = (prompt: string, ...res: RegExp[]) =>
	prompt.split("\n").filter((l) => res.every((r) => r.test(l)));

/** The prompt's "- Development flow…" rule. */
const flowLine = (prompt: string) => {
	const l = prompt.split("\n").find((x) => x.startsWith("- Development flow"));
	assert.ok(l, "a Development flow rule");
	return l;
};

/**
 * What every feature, bug and refactor prompt must say about e2e runs: no step asks
 * for a full e2e (any sentence naming a full / no --file e2e run only says
 * that the daily full test covers it), the hand-in condition is --file runs
 * of its own and related e2e files after the last code change, all
 * passing, and the full e2e is the daily full test's.
 */
function assertFileRunsOnly(prompt: string) {
	const asksFull = sentencesOf(prompt).filter(
		(s) =>
			/full e2e|without --file|no --file|e2e \(no --file\)/i.test(s) &&
			!/daily/i.test(s),
	);
	assert.deepEqual(
		asksFull,
		[],
		"no sentence asks for a full e2e (ticket test e2e without --file)",
	);
	assert.ok(
		linesMatching(
			prompt,
			/last (code )?change/i,
			/--file/,
			/\bown\b/i,
			/related/i,
			/\b(pass|passes|passing|green)\b/i,
			/hand(ing)? (it )?in/i,
		).some((l) => !/without --file|no --file/.test(l)),
		"a hand-in condition: after the last code change, --file runs of this ticket's own e2e files and related ones, all passing",
	);
	assert.ok(
		linesMatching(prompt, /full e2e/i, /daily full test/i).length > 0,
		"says the daily full test covers the full e2e",
	);
}

/** A fake .fox/test-e2e: its one file prints a passing test tagged AC1. */
const OWN = "runner/test/e2e-own.test.ts";
const OTHER = "runner/test/e2e-other.test.ts";
const fakeE2e = (id: number) =>
	[
		"#!/usr/bin/env bash",
		'cd "$(dirname "$0")/.."',
		`files=(${OWN} ${OTHER})`,
		`if [[ \${1:-} == --list ]]; then printf "%s\\n" "\${files[@]}"; exit 0; fi`,
		'if (( $# )); then files=("$@"); fi',
		"n=0 pass=0 fail=0",
		`for f in "\${files[@]}"; do`,
		'\tcase "$f" in',
		`\t${OWN}) n=$((n+1)); pass=$((pass+1)); echo "ok $n - own works [FOX-${id} AC1]" ;;`,
		`\t${OTHER}) n=$((n+1)); fail=$((fail+1)); echo "not ok $n - other breaks" ;;`,
		"\tesac",
		"done",
		'echo "1..$n"',
		'echo "# pass $pass"',
		'echo "# fail $fail"',
		"(( fail == 0 ))",
		"",
	].join("\n");

export function register(ctx: MainCtx) {
	const { listed, quietNova, startPlanner, tickets } = ctx;

	describe("hand-in on --file e2e runs; the full e2e is the daily test's (FOX-124)", () => {
		before(quietNova);
		let repo: string;
		let planner: Awaited<ReturnType<typeof startPlanner>>;
		const opened: string[] = [];
		const made: number[] = [];

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = gitRepo(listed(join(ctx.tmp, "fox124-prompt-repo")));
			planner = await startPlanner(repo);
			opened.push(planner.sessionId);
		});
		after(async () => {
			for (const sessionId of opened.reverse())
				await ctx.device.command("session.close", { sessionId });
			for (const id of made)
				if (!["done", "cancelled"].includes(tickets.get(id)?.status ?? ""))
					tickets.setStatusByUser(id, "cancelled");
		});

		/** A `kind` ticket drafted by the planner, approved and started: its prompt (skeleton and phase documents, FOX-116). */
		const promptOf = async (kind: string, title: string) => {
			const d = await kindDraft(planner.env, {
				title,
				criteria: ["Given one, When two, Then three"],
				kind,
			});
			assert.equal(d.code, 0, d.stderr);
			const id = d.id as number;
			made.push(id);
			const s = await startKindTicket(ctx, repo, id);
			opened.push(s.sessionId);
			tickets.setStatusByUser(id, "cancelled");
			assert.equal(kindOf(tickets.get(id)), kind);
			return ticketPromptOf(s.init.argv);
		};

		test("a new feature ticket's prompt: flow RED → GREEN → simplify → review → (fix → review) → hand in with no full e2e step; no line asks for ticket test e2e without --file; hand in once --file runs of its own and related e2e files pass after the last code change; the daily full test covers the full e2e [FOX-124 AC1]", async () => {
			const prompt = await promptOf("feature", "FOX-124 feature prompt");
			const flow = flowLine(prompt);
			assert.match(
				flow,
				/RED \([^)]*\) → GREEN \([^)]*\) → simplify \([^)]*\) → review → \(fix → review[^)]*\) → keep or delete \([^)]*\) → hand in/,
				flow,
			);
			assert.doesNotMatch(flow, /full e2e|no --file/);
			assertFileRunsOnly(prompt);
		});

		test("a new bug ticket's prompt: flow RED → hypotheses → fix → simplify → review → (fix → review) → hand in with no full e2e step; same --file hand-in condition and daily full test note as a feature [FOX-124 AC2]", async () => {
			const prompt = await promptOf("bug", "FOX-124 bug prompt");
			const flow = flowLine(prompt);
			assert.match(
				flow,
				/RED \([^)]*\) → hypotheses \([^)]*\) → fix \([^)]*\) → simplify \([^)]*\) → review → \(fix → review[^)]*\) → keep or delete \([^)]*\) → hand in/,
				flow,
			);
			assert.doesNotMatch(flow, /full e2e|no --file/);
			assertFileRunsOnly(prompt);
		});

		test("a new refactor ticket's prompt (since FOX-191): the change → unit and the related e2e (--file) → review → hand in, nothing run before the change; same --file hand-in condition and daily full test note as a feature [FOX-124 AC4]", async () => {
			const prompt = await promptOf("refactor", "FOX-124 refactor prompt");
			const flow = flowLine(prompt);
			assert.match(flow, /change.*→.*unit.*e2e.*--file.*→ review.*→ hand in/);
			assert.doesNotMatch(flow, /full e2e|no --file|before any change/i);
			assertFileRunsOnly(prompt);
		});

		test("a feature ticket whose latest e2e is a --file partial run with all its criteria passing hands in with ticket status review, no full e2e record needed [FOX-124 AC3]", async () => {
			await quietNova();
			const scoped = listed(join(ctx.tmp, "fox124-handin-repo"));
			const t = tickets.create(
				{
					title: "FOX-124 hand in on a partial run",
					repo: scoped,
					story: "s",
					acceptance: ["the own file passes"],
					weight: "light",
				},
				"user",
			);
			made.push(t.id);
			gitRepo(scoped, {
				".fox/test-e2e": fakeE2e(t.id),
				[OWN]: 'import { test } from "node:test";\n',
				[OTHER]: 'import { test } from "node:test";\n',
			});
			await ctx.approve(t.id);
			const ack = await ctx.device.command("session.create", {
				cwd: scoped,
				prompt: "go",
				ticket: t.id,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const { sessionId } = ack.result as { sessionId: string };
			opened.push(sessionId);
			const init = await sessionInit(ctx.device, sessionId);
			const env = init.foxEnv;

			// The work, committed in the session's worktree.
			const wt = git(init.cwd, "rev-parse", "--show-toplevel");
			git(wt, "commit", "-q", "--allow-empty", "-m", "the change");

			const run = await runnerCli(env, [
				"ticket",
				"test",
				"e2e",
				"--file",
				OWN,
			]);
			assert.equal(run.code, 0, `${run.stdout}\n${run.stderr}`);
			const rec = tickets.get(t.id)?.tests.e2e as
				| { ok: boolean; files?: string[] }
				| undefined;
			assert.deepEqual(rec?.files, [OWN], "the latest e2e is partial");
			assert.equal(rec?.ok, true);
			assert.equal(tickets.get(t.id)?.acceptance[0].e2e, "passing");

			const r = await runnerCli(env, ["ticket", "status", "review"]);
			assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
			assert.equal(tickets.get(t.id)?.status, "review");
		});
	});
}
