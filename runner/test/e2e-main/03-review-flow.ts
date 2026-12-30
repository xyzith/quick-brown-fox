/**
 * The ticket session's flow: refactor and review rounds before handing in (#30). A module of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { SessionHistory, SessionInfo, Weight } from "@fox/shared";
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
		/** Approve a fresh ticket of `weight` and start it: its session. */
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
			return { id: t.id, sessionId, init };
		};
		/** The flow every ticket session's prompt must carry (AC3). */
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
			heavy = await start("heavy");
		});
		after(async () => {
			for (const sessionId of opened)
				await ctx.device.command("session.close", { sessionId });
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
				subject: "add the work",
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
	});
}
