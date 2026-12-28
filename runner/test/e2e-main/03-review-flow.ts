/**
 * The ticket session's flow: refactor and review rounds before handing in (#30). A module of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { SessionHistory, SessionInfo, Weight } from "@fox/shared";
import {
	managerPrompt,
	plannerPrompt,
	workerTicketPrompt,
} from "../../src/manager.ts";
import { controlSocket } from "../../src/paths.ts";
import { ticketCall } from "../../src/worker-cli.ts";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { ticketPromptOf } from "../fixtures/phase-docs.ts";
import { gitRepo, waitFor } from "../fixtures/util.ts";

export function register(ctx: MainCtx) {
	const { approve, listed, quietNova, tickets } = ctx;
	describe("ticket session flow: refactor and review rounds before handing in (#30)", () => {
		before(quietNova);
		let repo: string;
		const opened: string[] = [];
		/** One light and one heavy ticket, started once; AC3 takes the heavy one back. */
		let light: Awaited<ReturnType<typeof start>>;
		let heavy: Awaited<ReturnType<typeof start>>;
		const sock = () => controlSocket(ctx.paths);
		/** Every claude process a session ran (one init per spawn). */
		const initsOf = async (sessionId: string) =>
			(
				await ctx.device.request<SessionHistory, "session.history">(
					"session.history",
					{ sessionId, fromSeq: 0 },
				)
			).events
				.map(
					(e) =>
						e.event as {
							foxEnv?: Record<string, string>;
							argv?: string[];
						},
				)
				.filter((e) => e.foxEnv && e.argv) as {
				foxEnv: Record<string, string>;
				argv: string[];
			}[];
		/** Approve a fresh ticket of `weight` and start it: its session and first system prompt. */
		const start = async (weight: Weight) => {
			const t = tickets.create(
				{
					title: `review flow ${weight}`,
					repo,
					story: "身為擁有者，我希望流程固定。",
					acceptance: ["Given 開工，When 讀 prompt，Then 有流程"],
					weight,
				},
				"user",
			);
			await approve(t.id);
			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "go",
				ticket: t.id,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const sessionId = (ack.result as { sessionId: string }).sessionId;
			opened.push(sessionId);
			const [init] = await waitFor(async () => {
				const i = await initsOf(sessionId);
				return i.length ? i : undefined;
			}, `init of ${sessionId}`);
			return { id: t.id, sessionId, init, prompt: ticketPromptOf(init.argv) };
		};
		/** The flow every ticket session's prompt must carry (AC1, AC3). */
		const assertFlow = (prompt: string) => {
			assert.match(
				prompt,
				/RED .*→ GREEN .*→ simplify \(.*\) → review → \(fix → review, as needed\) → keep or delete \([^)]*\) → hand in/,
			);
			assert.match(
				prompt,
				/before the first review, run simplify once\. .*then run "\$FOX_RUNNER_BIN" ticket test unit and "\$FOX_RUNNER_BIN" ticket test e2e --file \(your e2e files and the related ones\); both must pass before the review loop starts/,
			);
			assert.match(
				prompt,
				/review the whole branch against its base main \(every commit on this branch: git diff main\.\.\.HEAD\)/,
			);
			assert.match(
				prompt,
				/runs only the built-in code-review skill through the Skill tool \(never simplify\)/,
			);
			assert.match(prompt, /code-review with effort/);
			assert.match(
				prompt,
				/built-in simplify skill through the Skill tool \(args "main\.\.\.HEAD": the whole branch against its base; reuse, simplification, efficiency/,
			);
			assert.match(
				prompt,
				/One review = one code-review over the branch as it is now/,
			);
			assert.match(
				prompt,
				/Review summary: before ticket status review, post it with ticket progress: how many reviews and fixes ran, what simplify changed \(the edits you kept, the ones you reverted and why\), what each review found, what you changed, what you did not change and why/,
			);
			assert.match(
				prompt,
				/Done means, in this order: .*GREEN.*simplify run once.*reviews and fixes until a review finds nothing major.*review summary posted with ticket progress.*Then set status review/,
			);
			// Nothing of the old rounds (#30) is left to contradict the loop (#64).
			for (const stale of [
				/at most 3 rounds/,
				/up to 3 again/,
				/after 3 rounds/,
				/review → fix → hand in/,
				/One review round/,
			])
				assert.doesNotMatch(prompt, stale);
		};

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = gitRepo(listed(join(ctx.tmp, "review-repo")));
			light = await start("light");
			heavy = await start("heavy");
		});
		after(async () => {
			for (const sessionId of opened)
				await ctx.device.command("session.close", { sessionId });
		});

		test("a started ticket's session gets the flow: simplify once with tests green, whole-branch /code-review rounds (≤3) until nothing major, a review summary in progress, then status review [FOX-30 AC1]", async () => {
			const { prompt } = light;
			assertFlow(prompt);
			// Review comes before handing in, and the summary before status review.
			assert.ok(
				prompt.indexOf("- Review summary:") < prompt.indexOf("- Done means") &&
					prompt.indexOf("- Review:") < prompt.indexOf("- Done means"),
			);
		});

		test("a light ticket's prompt runs /code-review at medium, a heavy one's at high [FOX-30 AC2]", async () => {
			assert.match(
				light.prompt,
				/code-review with effort medium \(args "medium main\.\.\.HEAD"/,
			);
			assert.match(light.prompt, /this ticket's weight is light, so medium/);
			assert.doesNotMatch(light.prompt, /effort high/);
			assert.match(
				heavy.prompt,
				/code-review with effort high \(args "high main\.\.\.HEAD"/,
			);
			assert.match(heavy.prompt, /this ticket's weight is heavy, so high/);
			assert.doesNotMatch(heavy.prompt, /effort medium/);
			for (const p of [light, heavy])
				assert.match(p.prompt, /never max or ultra/);
		});

		test("a ticket back from 退回重做 resumes its session with the same flow, and the review must cover this time's changes [FOX-30 AC3]", async () => {
			const { id, sessionId, init } = heavy;
			const wt = (
				await ctx.device.request<{ sessions: SessionInfo[] }, "session.list">(
					"session.list",
					{},
				)
			).sessions.find((x) => x.sessionId === sessionId)?.worktree;
			assert.ok(wt, "worktree");
			const g = (...args: string[]) =>
				execFileSync(
					"git",
					[
						"-C",
						wt.path,
						"-c",
						"user.name=t",
						"-c",
						"user.email=t@example.invalid",
						...args,
					],
					{ encoding: "utf8" },
				);
			await writeFile(join(wt.path, "work.txt"), "w\n");
			g("add", ".");
			g("commit", "-qm", "work");
			await ticketCall(sock(), init.foxEnv.FOX_SESSION_TOKEN, "status", {
				status: "review",
			});
			assert.equal(tickets.get(id)?.status, "review");
			// End its claude once the first turn is over (the worktree has work,
			// so it stays; close refuses mid-turn, so try until the runner has
			// seen the result): the next start resumes the session, a new
			// process with a freshly built prompt.
			await waitFor(
				async () =>
					(await ctx.device.command("session.close", { sessionId })).ok,
				"close after the first turn",
			);

			await approve(id, { prompt: "也加上 README" });
			const again = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "go on",
				ticket: id,
			});
			assert.equal(again.ok, true, again.error ?? "");
			assert.equal(
				(again.result as { sessionId: string }).sessionId,
				sessionId,
			);
			const inits = await waitFor(async () => {
				const i = await initsOf(sessionId);
				return i.length >= 2 ? i : undefined;
			}, "the resumed process's init");
			const argv = inits.at(-1)?.argv as string[];
			assert.ok(argv.includes("--resume"), "resumed, not a new session");
			const prompt = ticketPromptOf(argv);
			assertFlow(prompt);
			assert.match(
				prompt,
				/code-review with effort high/,
				"weight kept on resume",
			);
			assert.match(
				prompt,
				/If the ticket comes back to you \(.*Accept failed, Send back\).*[Bb]efore handing in again, go through the whole flow once more: simplify, then the review loop again with a fresh limit \(the fix count starts at 0\) over the whole branch against its base, which now includes the changes you made this time; make sure those new changes are reviewed, and post a new review summary/,
			);
		});

		test("major = can really happen in actual use and has a real effect; rare or harmless findings are not fixed but listed with why in the review summary, light and heavy alike [FOX-64 AC1]", async () => {
			for (const { prompt } of [light, heavy]) {
				assert.match(
					prompt,
					/A major finding is a problem that can really happen in actual use and, when it does, has a real effect/,
				);
				assert.match(
					prompt,
					/A finding that would almost never happen in actual use, or does no real harm if it does, is not major, even a real bug: do not fix it \(no patches for it\); list it in the review summary with why/,
				);
				assert.match(
					prompt,
					/what you did not change and why \(minor findings included: why each is not major\)/,
				);
				// A confirmed bug no longer counts by itself (#30's "always counts").
				assert.doesNotMatch(prompt, /always counts/);
			}
		});

		test("the loop starts and ends with a review (code-review only): none major → hand in; major and under 3 fixes → fix, commit, unit + e2e, review again; at most 3 fixes and 4 reviews, never an unreviewed fix [FOX-64 AC2]", async () => {
			const { prompt } = light;
			assert.match(
				prompt,
				/One review = one code-review over the branch as it is now\. Start with a review\./,
			);
			assert.match(
				prompt,
				/No major findings → hand in once the --file e2e run after your last code change passed/,
			);
			assert.match(
				prompt,
				/Major findings and fewer than 3 fixes so far → one fix: fix every major finding of that review, commit, run "\$FOX_RUNNER_BIN" ticket test unit and "\$FOX_RUNNER_BIN" ticket test e2e --file \(your e2e files and the related ones\) again, then review again\./,
			);
			assert.match(
				prompt,
				/So at most 3 fixes and 4 reviews, and every fix is followed by a review/,
			);
			assert.match(
				prompt,
				/The flow always ends with a review: never hand in a change no review saw \(the exceptions: the keep-or-delete step, which touches only tests, and a clean merge of the moved base, see Done means\)/,
			);
			assert.match(
				prompt,
				/at most 3 fixes, so at most 4 reviews; the last code change before handing in is reviewed/,
			);
			// A merge of the moved base after the last review: only a
			// conflicted one gets a review, of its resolution, not a fix.
			assert.match(
				prompt,
				/merge the base, run only "\$FOX_RUNNER_BIN" ticket test unit \(no e2e: the daily full test of main covers it\), hand in; that merge needs no new review unless it conflicted: then code-review only your resolution once \(git show --remerge-diff on the merge\), not counted as a fix/,
			);
		});

		test("after the 3rd fix the 4th review still finds major ones: no fix, no hand-in, ticket blocker sorting each into (a) requirement impossible / contradictory (AC or story, why) or (b) plain mistake (where, what, how), then stop, even if all are (b) [FOX-64 AC3]", async () => {
			const { prompt } = light;
			assert.match(
				prompt,
				/Stop at the limit: if the review after fix 3 \(review 4\) still has major findings, do not fix them and do not hand in/,
			);
			assert.match(
				prompt,
				/Report ticket blocker \(--where review\) whose need lists every remaining major finding under one of two kinds: \(a\) the requirement cannot be met or contradicts itself: which criterion \(AC id\) or part of the story, and why it cannot be done; \(b\) a plain mistake that can still be fixed: where, what is wrong, how you would fix it\. Then stop and wait for the owner\./,
			);
			assert.match(
				prompt,
				/Stop even when every remaining finding is \(b\): no extra fix\./,
			);
		});

		test("before the limit: a major finding judged to come from conflicting or impossible requirements stops the fixing at once, with the same two-kind blocker [FOX-64 AC4]", async () => {
			const { prompt } = light;
			assert.match(
				prompt,
				/Stop early: before the limit is used up, if you judge that a major finding comes from requirements that contradict each other or cannot be met \(fixing one place breaks another\), stop fixing at once: report ticket blocker \(--where review\) in the same two-kind format \(\(a\) and \(b\) above\) and stop; answered, it goes on as above\./,
			);
			// Answered, it goes on with a fresh limit.
			assert.match(
				prompt,
				/When the owner answers such a blocker \(Unblock\), first apply the answer \(change what it asks, commit, run unit and e2e\), then the fix count starts again at 0: start with a review/,
			);
		});

		test("the ticket session is told to spawn subagents with the Agent tool, in the foreground (run_in_background false), as the owner's request [FOX-69 AC1]", async () => {
			for (const { prompt } of [light, heavy]) {
				assert.match(
					prompt,
					/Subagents \(the owner's request; it overrides the default of not spawning agents unless asked\): hand these steps to subagents with the Agent tool: writing the e2e tests in RED, running the tests and reading their failures, the simplify step, and every review/,
				);
				assert.match(
					prompt,
					/Each one runs in the foreground \(the runner turns background tasks off\): the Agent tool returns when the subagent is done, with its report, so wait for it; nothing keeps running after a subagent reports, and once your turn ends nobody wakes you\./,
				);
				// A fork would carry the author's context into the "third party".
				assert.match(prompt, /a fresh general-purpose subagent, never a fork/);
				assert.match(prompt, /Subagents never commit; you do\./);
			}
		});

		test("RED: a test subagent writes the e2e tests from the spec (ticket show) only and reports files, [ACn] test names and that they fail; unit tests stay with the main session [FOX-69 AC2]", async () => {
			const { prompt } = light;
			assert.match(
				prompt,
				/RED \(a test subagent writes the e2e tests for the criteria; see them fail\)/,
			);
			assert.match(
				prompt,
				/RED: a test subagent writes the e2e tests for the criteria\. Give it the spec only \(it reads ticket show\) and the repo's test conventions .*, no ideas about the implementation\./,
			);
			assert.match(
				prompt,
				/reports back briefly: the files, the \[FOX-N ACn\] test names, and that each fails as expected\./,
			);
			assert.match(
				prompt,
				/Unit tests stay with you: write them with the implementation in GREEN\./,
			);
		});

		test("running tests: a subagent runs ticket test unit / e2e, changes no code and returns a short summary of the failures (test, cause, file:line), not the full output; the main session fixes [FOX-69 AC3]", async () => {
			const { prompt } = light;
			assert.match(
				prompt,
				/Running tests: a subagent runs "\$FOX_RUNNER_BIN" ticket test unit \/ ticket test e2e/,
			);
			assert.match(
				prompt,
				/It does not change code: it only diagnoses, and returns only a short summary of the failures \(each failing test, its cause, file:line\), never the full output\. You make the fixes\./,
			);
		});

		test("one review: a review subagent runs only code-review (effort by weight), changes nothing and reports findings without judging major; the main session judges and fixes, fix limit 3 [FOX-69 AC4]", async () => {
			for (const [{ prompt }, e] of [
				[light, "medium"],
				[heavy, "high"],
			] as const) {
				assert.match(
					prompt,
					new RegExp(
						`Each review is run by a review subagent: it runs only the built-in code-review skill through the Skill tool \\(never simplify\\), with that whole diff as its target: code-review with effort ${e} \\(args "${e} main\\.\\.\\.HEAD"`,
					),
				);
				assert.match(
					prompt,
					/The review subagent changes and commits nothing and does not judge which findings are major: it reports every finding \(file:line, what is wrong\)\./,
				);
				assert.match(
					prompt,
					/You judge: commit your work before each review, decide which findings are major \(the loop below\) and fix them\./,
				);
				// The loop itself is as before (#64).
				assert.match(
					prompt,
					/So at most 3 fixes and 4 reviews, and every fix is followed by a review/,
				);
			}
		});

		test("the subagent rules are the ticket session's only: manager, worker and planner prompts have none [FOX-69 AC6]", async () => {
			const SUB = /subagent|Agent tool|run_in_background/;
			// Positive control: the lead's prompt has them.
			assert.match(light.prompt, SUB);
			for (const p of [
				managerPrompt(repo, light.id),
				managerPrompt(repo),
				workerTicketPrompt(light.id),
				plannerPrompt(repo),
				plannerPrompt(repo, { repo: "/srv/other-repo" }),
			])
				assert.doesNotMatch(p, SUB);
		});
	});
}
