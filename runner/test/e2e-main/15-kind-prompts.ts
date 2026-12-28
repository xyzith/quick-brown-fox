/**
 * FOX-104: the system prompt a ticket session gets, by the ticket's kind:
 * feature as before (double loop TDD), bug (hypothesis-driven debugging),
 * refactor (behaviour kept, no RED), docs (cold read). A module of
 * e2e-main.test.ts (FOX-67). Helpers: fixtures/ticket-kind.ts.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { LANGUAGE_RULE } from "../../src/manager.ts";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import {
	beforePrompt,
	promptRules,
	ticketPromptOf,
} from "../fixtures/phase-docs.ts";
import { kindDraft, kindOf, startKindTicket } from "../fixtures/ticket-kind.ts";
import { gitRepo, waitFor } from "../fixtures/util.ts";

export function register(ctx: MainCtx) {
	const { listed, quietNova, startPlanner, tickets } = ctx;

	describe("ticket session prompts by kind (FOX-104)", () => {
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
			repo = gitRepo(listed(join(ctx.tmp, "kind-prompt-repo")));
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

		/**
		 * A `kind` draft by the planner, approved and started; its session's
		 * system prompt (the ticket is cancelled after, so the next start
		 * has room).
		 */
		const promptOf = async (kind: string | undefined, title: string) => {
			const d = await kindDraft(planner.env, {
				title,
				criteria: [
					"Given one, When two, Then three",
					"Given four, When five, Then six",
				],
				kind,
			});
			assert.equal(d.code, 0, d.stderr);
			const id = d.id as number;
			made.push(id);
			const s = await startKindTicket(ctx, repo, id);
			opened.push(s.sessionId);
			tickets.setStatusByUser(id, "cancelled");
			return { id, prompt: ticketPromptOf(s.init.argv), base: s.base };
		};
		/** The prompt's lines that start with `- ` (its rules). */
		const rules = (prompt: string) =>
			prompt.split("\n").filter((l) => l.startsWith("- "));
		/** Lines of `prompt` that match every one of `res`. */
		const linesWith = (prompt: string, ...res: RegExp[]) =>
			prompt
				.split("\n")
				.filter((l) => res.every((r) => r.test(l)))
				.join("\n");

		test("a feature ticket's session gets exactly the prompt a ticket got before kinds (RED e2e → GREEN → simplify → review → full e2e) [FOX-104 AC4]", async () => {
			const f = await promptOf("feature", "Feature prompt");
			assert.equal(kindOf(tickets.get(f.id)), "feature");
			// FOX-116: the same rules, now split into a skeleton and phase documents.
			assert.ok(f.prompt.startsWith(`${LANGUAGE_RULE}\n\n`));
			assert.deepEqual(
				promptRules(
					beforePrompt("ticket-feature-light", { id: f.id, base: f.base }),
				).filter((r) => !f.prompt.includes(r)),
				[],
				"every rule of the pre-FOX-104 ticket prompt, word for word",
			);
			// A draft with no --kind is a feature and gets the same.
			const n = await promptOf(undefined, "No kind prompt");
			assert.equal(kindOf(tickets.get(n.id)), "feature");
			const norm = (p: string, id: number) =>
				p
					.replaceAll(`FOX-${id}`, "FOX-X")
					.replace(/\/\S*\/plugin\//g, "PLUGIN/");
			assert.equal(norm(n.prompt, n.id), norm(f.prompt, f.id));
			assert.match(
				f.prompt,
				/RED \(a test subagent writes the e2e tests for the criteria; see them fail\) → GREEN \(make them and the unit tests pass\) → simplify \([^)]*\) → review/,
			);
			for (const other of [/ticket ac\b/, /cold read/i, /hypothes/i])
				assert.doesNotMatch(f.prompt, other);
		});

		test("a bug ticket's session: RED's [FOX-N ACn] e2e must fail with the bug's own symptom; each hypothesis states a prediction and what refutes it, its verdict in ticket progress; a minimal fix only after the root cause is confirmed, then simplify (FOX-206); 3 refuted hypotheses in a row or no reproduction → ticket blocker [FOX-104 AC5]", async () => {
			const { id, prompt } = await promptOf("bug", "Bug prompt");
			assert.equal(kindOf(tickets.get(id)), "bug");
			// 1) Reproduce: the e2e fails with the symptom itself.
			assert.match(prompt, /\bRED\b/);
			assert.match(prompt, /\[FOX-N ACn\]|\[FOX-\d+ ACn\]/);
			assert.ok(
				linesWith(prompt, /symptom|症狀/i, /fail/i),
				"RED fails with the bug's symptom",
			);
			assert.ok(
				linesWith(
					prompt,
					/unit/i,
					/e2e/i,
					/replace|instead|not a substitute|取代/i,
				),
				"a unit test may be added, not instead of the e2e",
			);
			// 2) Hypotheses: prediction, refutation, the verdict recorded.
			const hyp = linesWith(prompt, /hypothes/i);
			assert.match(hyp, /predict/i, "each hypothesis has a prediction");
			assert.match(hyp, /refute|disprove|falsif/i, "and what refutes it");
			assert.match(hyp, /ticket progress/, "verdicts in ticket progress");
			assert.match(hyp, /evidence/i, "with the evidence");
			// 3) Root cause first, then the smallest fix; no refactor in it.
			assert.ok(
				linesWith(prompt, /root cause/i, /minimal|smallest/i),
				"a minimal fix once the root cause is confirmed",
			);
			assert.doesNotMatch(prompt, /→ refactor →/);
			assert.ok(
				!rules(prompt).some((l) => /^- Refactor\b/.test(l)),
				"no refactor rule",
			);
			assert.doesNotMatch(prompt, /one refactor pass/);
			// Stop: 3 refuted in a row, or no reproduction → blocker.
			const stop = linesWith(prompt, /ticket blocker/, /hypothes/i);
			assert.match(stop, /\b3\b|three/i, "three refuted hypotheses");
			assert.match(stop, /reproduc/i, "or no reproduction");
			// The review loop and hand-in as before; the last e2e is --file (FOX-124).
			assert.match(prompt, /code-review/);
			assert.match(prompt, /Never run ticket test e2e without --file/);
			assert.doesNotMatch(prompt, /ticket ac\b/);
		});

		test("a refactor ticket's session: no RED; unit and the related e2e green after the change (since FOX-191 no run before it); the review checks that outside behaviour did not change; each criterion reported with ticket ac [FOX-104 AC6]", async () => {
			const { id, prompt } = await promptOf("refactor", "Refactor prompt");
			assert.equal(kindOf(tickets.get(id)), "refactor");
			assert.ok(!rules(prompt).some((l) => /^- RED\b/.test(l)), "no RED rule");
			assert.doesNotMatch(prompt, /RED \(a test subagent/);
			assert.doesNotMatch(prompt, /test subagent writes the e2e tests/);
			assert.match(prompt, /ticket test unit/);
			assert.match(prompt, /ticket test e2e/);
			const runs = linesWith(prompt, /ticket test (unit|e2e)/);
			assert.match(runs, /after/i, "a run after the change");
			assert.doesNotMatch(runs, /before any change/i, "none before it");
			assert.match(runs, /green|pass/i);
			assert.ok(
				linesWith(prompt, /review/i, /behaviou?r/i, /chang/i),
				"the review checks the behaviour is unchanged",
			);
			assert.match(prompt, /ticket ac AC\w* --checked/);
			assert.match(prompt, /--note/);
		});

		test("a docs ticket's session: no e2e and no RED; a fresh general-purpose subagent (not a fork) cold-reads with only the docs and the criteria's scenarios and reports; the session judges intent and steps, at most 3 rounds else ticket blocker; then doc-check, unit and one review; each criterion with ticket ac citing the report [FOX-104 AC7]", async () => {
			const { id, prompt } = await promptOf("docs", "Docs prompt");
			assert.equal(kindOf(tickets.get(id)), "docs");
			assert.ok(!rules(prompt).some((l) => /^- RED\b/.test(l)), "no RED rule");
			assert.doesNotMatch(prompt, /RED \(a test subagent/);
			assert.doesNotMatch(prompt, /test subagent writes the e2e tests/);
			// The cold read.
			const cold = linesWith(prompt, /cold read/i);
			assert.ok(cold, "a cold read rule");
			assert.match(prompt, /general-purpose/);
			assert.ok(linesWith(prompt, /fork/i, /not|never/i), "not a fork");
			assert.match(cold, /scenario|情境/i, "the criteria's scenarios");
			assert.ok(
				linesWith(prompt, /scenario|情境/i, /only|not add|own/i),
				"only the scenarios the criteria give",
			);
			assert.ok(
				linesWith(prompt, /intent|意圖/i, /(not|never|without)/i),
				"the reader is not told the intent or what changed",
			);
			assert.match(cold, /report/i, "it writes a report");
			assert.ok(
				linesWith(prompt, /report/i, /intent|意圖/i),
				"the session judges the intent from the report",
			);
			const rounds = linesWith(prompt, /round/i, /ticket blocker/);
			assert.match(rounds, /\b3\b|three/i, "at most 3 rounds, then blocker");
			// After it passes: doc-check, unit, one review.
			assert.match(prompt, /doc-check/);
			assert.match(prompt, /ticket test unit/);
			assert.match(prompt, /code-review/);
			assert.match(prompt, /never simplify/);
			// Each criterion reported, citing the report.
			assert.match(prompt, /ticket ac AC\w* --checked/);
			assert.ok(
				linesWith(prompt, /ticket ac/, /report/i),
				"its note cites the cold read report",
			);
		});
	});
}
