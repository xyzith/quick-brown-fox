/**
 * A ticket session's reports and tests, its hand-in, and 驗收: keeping up with the base (#33), the canonical copy, conflicts sent back (#35), merge forecasts (#34), the squash commit (#41). A module of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import type {
	CommandBodies,
	SessionHistory,
	SessionInfo,
	Ticket,
} from "@fox/shared";
import type { Page } from "playwright";
import { controlSocket } from "../../src/paths.ts";
import { ticketCall, workerCall } from "../../src/worker-cli.ts";
import { acceptKit, type MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { ticketPromptOf } from "../fixtures/phase-docs.ts";
import { signedRepo } from "../fixtures/repos.ts";
import {
	button,
	openTicket,
	reloadTickets,
	runnerRows,
	ticketDetail,
	ticketRow,
} from "../fixtures/tickets-ui.ts";
import { gitRepo, waitFor } from "../fixtures/util.ts";

export function register(ctx: MainCtx) {
	const {
		ROOMY,
		approve,
		freeNova,
		listed,
		quietNova,
		sessionCount,
		setAutoStart,
		tamper,
		tickets,
		ticketsPage,
	} = ctx;
	/**
	 * Listed temp repo `repo` gets `script` as its deploy script, signed by
	 * the paired device as the Repos tab saves it (FOX-128), and a README so
	 * its first commit is not empty.
	 */
	const deployScript = async (repo: string, script: string) => {
		await writeFile(join(repo, "README"), "x\n");
		const i = ctx.testRepos.findIndex((r) => r.name === repo);
		ctx.testRepos[i] = await signedRepo(ctx.device.key, {
			name: repo,
			path: repo,
			deploy: script,
		});
	};
	test("a ticket: one session starts on it in a worktree, reports, tests map to criteria", async () => {
		// The impostor test before this one bumped the runner off the hub.
		await waitFor(
			() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
			"runner and device online",
			15_000,
		);
		const repo = listed(join(ctx.tmp, "ticket-repo"));
		const t = tickets.create(
			{
				title: "Dark mode",
				repo,
				story: "As the owner I want dark mode.",
				acceptance: ["page is dark", "toggle persists"],
			},
			"user",
		);
		// Its e2e script: results tagged with this ticket (FOX-67).
		gitRepo(repo, {
			"fake.e2e.ts": "\n",
			".fox/test-e2e": `if [ "$1" = --list ]; then echo fake.e2e.ts; exit 0; fi\necho "ok 1 - dark page [FOX-${t.id} AC1]"\necho "not ok 2 - toggle [FOX-${t.id} AC2]"\necho "# pass 1"\necho "# fail 1"\nexit 1\n`,
		});
		const changed: number[] = [];
		const off = ctx.device.onTicket((id) => changed.push(id));

		// Not approved yet: refused.
		const early = await ctx.device.command("session.create", {
			cwd: repo,
			prompt: "go",
			manager: true,
			ticket: t.id,
		});
		assert.equal(early.ok, false);
		assert.match(early.error ?? "", /approve it first/);

		await approve(t.id);
		const ack = await ctx.device.command("session.create", {
			cwd: repo,
			prompt: "go",
			manager: true,
			ticket: t.id,
		});
		assert.equal(ack.ok, true, ack.error ?? "");
		const { sessionId: mgr } = ack.result as { sessionId: string };
		const init = await sessionInit(ctx.device, mgr, 10_000);
		const firstUser = await waitFor(
			async () => {
				const h = await ctx.device.request<SessionHistory, "session.history">(
					"session.history",
					{ sessionId: mgr, fromSeq: 0 },
				);
				const u = h.events.find(
					(e) => (e.event as { type: string }).type === "user",
				)?.event as { message: { content: { text: string }[] } } | undefined;
				return u?.message.content[0].text;
			},
			"manager's first user message",
			10_000,
		);
		assert.equal(init.foxEnv.FOX_TICKET, String(t.id));
		assert.match(
			firstUser,
			/^Work on Quick Brown Fox ticket FOX-\d+: Dark mode/,
		);
		assert.match(firstUser, /- \[AC2\] toggle persists/);
		assert.match(firstUser, /\ngo$/);
		const prompt = ticketPromptOf(init.argv);
		assert.match(prompt, /ticket FOX-\d+/);
		assert.equal(tickets.get(t.id)?.status, "running");
		assert.deepEqual(tickets.get(t.id)?.sessions, [mgr]);

		const sock = controlSocket(ctx.paths);
		const token = init.foxEnv.FOX_SESSION_TOKEN;
		const shown = (await ticketCall(sock, token, "show", {})) as {
			id: number;
			title: string;
		};
		assert.equal(shown.title, "Dark mode");
		await ticketCall(sock, token, "progress", { text: "planning" });

		// The ticket session works in its own worktree of the repo.
		const sess = (
			await ctx.device.request<{ sessions: SessionInfo[] }, "session.list">(
				"session.list",
				{},
			)
		).sessions.find((x) => x.sessionId === mgr);
		assert.ok(sess?.worktree && !sess.manager, "a worktree session");
		assert.match(prompt, /You own this ticket from start to finish/);
		await assert.rejects(
			workerCall(sock, token, "create", { prompt: "w" }),
			/manager token/,
		);

		// It runs the e2e script in its worktree; results land on the criteria.
		const run = (await ticketCall(sock, token, "test", {
			kind: "e2e",
			files: ["fake.e2e.ts"],
		})) as { pass: number; fail: number; ok: boolean };
		assert.deepEqual(
			{ pass: run.pass, fail: run.fail, ok: run.ok },
			{ pass: 1, fail: 1, ok: false },
		);
		let now = tickets.get(t.id);
		assert.deepEqual(
			now?.acceptance.map((c) => c.e2e),
			["passing", "failing"],
		);
		assert.equal(now?.tests.e2e?.by, mgr);
		await assert.rejects(
			ticketCall(sock, token, "test", { kind: "unit" }),
			/no \.fox\/test-unit/,
		);
		await assert.rejects(
			ticketCall(sock, token, "test", {
				kind: "e2e",
				files: ["fake.e2e.ts"],
				worker: mgr,
			}),
			/for managers/,
		);

		await ticketCall(sock, token, "decision", {
			what: "Drop old theme",
			why: "unused",
			reversible: false,
		});
		now = tickets.get(t.id);
		assert.equal(now?.status, "blocked");
		assert.equal(now?.decisions[0].by, mgr);
		assert.deepEqual(now?.sessions, [mgr]);
		await assert.rejects(
			ticketCall(sock, "forged", "show", {}),
			/no valid FOX_SESSION_TOKEN/,
		);
		assert.ok(changed.includes(t.id));
		off();
		await ctx.device.command("session.close", { sessionId: mgr });
	});

	test("驗收: the ticket session hands in its branch; 退回重做 continues the same session; a signed ticket.accept squashes, deploys, marks it done and cleans up", async () => {
		await waitFor(
			() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
			"runner and device online",
			15_000,
		);
		const repo = listed(join(ctx.tmp, "accept-repo"));
		const marker = join(ctx.tmp, "accept-deployed");
		const git = (cwd: string, ...args: string[]) =>
			execFileSync(
				"git",
				[
					"-C",
					cwd,
					"-c",
					"user.name=t",
					"-c",
					"user.email=t@example.invalid",
					...args,
				],
				{ encoding: "utf8" },
			).trim();
		await mkdir(repo, { recursive: true });
		git(repo, "init", "-q", "-b", "main");
		// The runner's squash wants a git identity: the repo's own.
		git(repo, "config", "user.name", "t");
		git(repo, "config", "user.email", "t@example.invalid");
		await deployScript(
			repo,
			`echo "ticket $FOX_TICKET" > ${JSON.stringify(marker)}\n`,
		);
		git(repo, "add", ".");
		git(repo, "commit", "-qm", "init");
		const t = tickets.create(
			{ title: "Accept me", repo, story: "s", acceptance: ["a"] },
			"user",
		);
		await approve(t.id);
		const ack = await ctx.device.command("session.create", {
			cwd: repo,
			prompt: "go",
			ticket: t.id,
		});
		assert.equal(ack.ok, true, ack.error ?? "");
		const { sessionId: sid } = ack.result as { sessionId: string };
		const historyOf = async (id: string) =>
			(
				await ctx.device.request<SessionHistory, "session.history">(
					"session.history",
					{ sessionId: id, fromSeq: 0 },
				)
			).events;
		const token = await waitFor(async () => {
			const e = (await historyOf(sid))[0]?.event as
				| { foxEnv?: Record<string, string> }
				| undefined;
			return e?.foxEnv?.FOX_SESSION_TOKEN;
		}, "ticket session init");
		const sock = controlSocket(ctx.paths);
		const wt = (
			await ctx.device.request<{ sessions: SessionInfo[] }, "session.list">(
				"session.list",
				{},
			)
		).sessions.find((x) => x.sessionId === sid)?.worktree;
		assert.ok(wt, "worktree");
		const branch = wt.branch;
		const wtPath = git(repo, "worktree", "list", "--porcelain")
			.split("\n\n")
			.find((b) => b.includes(`branch refs/heads/${branch}`))
			?.split("\n")[0]
			.slice("worktree ".length) as string;

		// Not committed yet: refused.
		await writeFile(join(wtPath, "feature.txt"), "done\n");
		await assert.rejects(
			ticketCall(sock, token, "status", { status: "review" }),
			/commit everything before handing in/,
		);
		git(wtPath, "add", ".");
		git(wtPath, "commit", "-qm", "feature");
		let head = git(wtPath, "rev-parse", "HEAD");
		await assert.rejects(
			ticketCall(sock, token, "status", { status: "review", branch: "main" }),
			/your own branch/,
		);
		// The runner's own words to the hub are not a session's to send.
		for (const op of ["accept", "start", "refuse"])
			await assert.rejects(
				ticketCall(sock, token, op, { result: "done" }),
				/unknown ticket command/,
			);
		await ticketCall(sock, token, "status", {
			status: "review",
			head: "f".repeat(40),
		});
		assert.deepEqual(
			{ ...tickets.get(t.id)?.delivery, at: undefined },
			{ branch, head, at: undefined },
		);

		// 退回重做 + 開工: the same session gets the ticket back, in the same worktree.
		await approve(t.id, { prompt: "也加上 README" });
		const again = await ctx.device.command("session.create", {
			cwd: repo,
			prompt: "go on",
			ticket: t.id,
		});
		assert.equal(again.ok, true, again.error ?? "");
		assert.equal((again.result as { sessionId: string }).sessionId, sid);
		await waitFor(
			() => tickets.get(t.id)?.status === "running",
			"running again",
		);
		assert.deepEqual(tickets.get(t.id)?.sessions, [sid]);
		const back = await waitFor(async () => {
			const users = (await historyOf(sid))
				.map(
					(e) =>
						e.event as {
							type: string;
							message?: { content: { text?: string }[] };
						},
				)
				.filter((e) => e.type === "user")
				.map((e) => e.message?.content[0]?.text ?? "");
			return users.find((x) => /is back/.test(x));
		}, "the 退回 brief in the same session");
		assert.match(back, /^Quick Brown Fox ticket FOX-\d+ \(Accept me\) is back/);
		assert.match(back, /也加上 README/);
		// That turn ends before 驗收 (the runner's close after it refuses a
		// session mid-turn, as in real use the owner presses it later).
		await waitFor(async () => {
			const types = (await historyOf(sid)).map(
				(e) => (e.event as { type: string; message?: unknown }).type,
			);
			const users = types.flatMap((x, i) => (x === "user" ? [i] : []));
			return types.indexOf("result", users.at(-1)) > 0;
		}, "the 退回 turn's result");
		await writeFile(join(wtPath, "README"), "r\n");
		git(wtPath, "add", ".");
		git(wtPath, "commit", "-qm", "readme");
		head = git(wtPath, "rev-parse", "HEAD");
		await ticketCall(sock, token, "status", { status: "review" });
		assert.equal(tickets.get(t.id)?.delivery?.head, head);

		const acc = await ctx.device.command("ticket.accept", { ticket: t.id });
		assert.equal(acc.ok, true, acc.error ?? "");
		await waitFor(
			() => tickets.get(t.id)?.status === "done",
			"ticket done after 驗收",
			15_000,
		);
		assert.equal(
			git(repo, "log", "-1", "--format=%s"),
			`FOX-${t.id}: Accept me`,
		);
		assert.equal(git(repo, "log", "-1", "--format=%P").split(" ").length, 1);
		assert.match(
			git(repo, "log", "-1", "--format=%B"),
			new RegExp(`Fox-Head: ${head}$`),
		);
		assert.equal((await readFile(marker, "utf8")).trim(), `ticket ${t.id}`);
		const texts = tickets.events(t.id).map((e) => e.text);
		assert.ok(
			texts.some((x) => /deploying/.test(x)),
			texts.join("\n"),
		);
		assert.ok(
			texts.some((x) => /review → done: .*deployed/.test(x)),
			texts.join("\n"),
		);
		// Cleaned up: the session ended, its worktree and branch are gone.
		await waitFor(
			async () => !existsSync(wtPath) && !git(repo, "branch", "--list", branch),
			"worktree and branch removed",
		);
	});

	describe("hand-in keeps up with the base; a 驗收 conflict sent back is a small fix (#33)", () => {
		before(quietNova);
		let repo: string;
		let marker: string;
		const {
			sock,
			git,
			commit,
			idle,
			backBrief,
			lastSystemPrompt,
			startTicket,
			sendBack,
			acceptFailed,
		} = acceptKit(ctx, () => repo);
		let a: Awaited<ReturnType<typeof startTicket>>;

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = listed(join(ctx.tmp, "keep-up-repo"));
			marker = join(ctx.tmp, "keep-up-deployed");
			await mkdir(repo, { recursive: true });
			git(repo, "init", "-q", "-b", "main");
			// The runner's squash wants a git identity: the repo's own.
			git(repo, "config", "user.name", "t");
			git(repo, "config", "user.email", "t@example.invalid");
			await deployScript(
				repo,
				`echo "ticket $FOX_TICKET" > ${JSON.stringify(marker)}\n`,
			);
			await writeFile(join(repo, "feature.txt"), "base\n");
			git(repo, "add", ".");
			git(repo, "commit", "-qm", "init");
			a = await startTicket("Keep up");
			await commit(a.wtPath, "feature.txt", "ticket side");
		});

		test("hand-in refused while the branch lacks the moved base main: it says merge main first and run only ticket test unit, not e2e; the ticket stays running; the rules' Done means say the same [FOX-70 AC1]", async () => {
			// Another ticket's 驗收 moved main on.
			await commit(repo, "other.txt", "another ticket");
			await assert.rejects(
				ticketCall(sock(), a.token, "status", { status: "review" }),
				(e: Error) => {
					assert.match(e.message, /does not contain the current base main/);
					assert.match(e.message, /merge main into your branch first/);
					assert.match(e.message, /run "\$FOX_RUNNER_BIN" ticket test unit/);
					assert.doesNotMatch(e.message, /ticket test e2e/);
					return true;
				},
			);
			const t = tickets.get(a.id);
			assert.equal(t?.status, "running");
			assert.equal(t?.delivery, undefined);
			// The session's rules: after merging the moved base, unit only;
			// a conflicted merge still gets one code-review of the resolution.
			const done = /- Done means, in this order: [^\n]*/.exec(
				await lastSystemPrompt(a.sid),
			)?.[0];
			assert.ok(done, "Done means");
			assert.match(
				done,
				/the branch contains the current base \(ticket status review refuses it otherwise: merge the base, run only "\$FOX_RUNNER_BIN" ticket test unit \(no e2e: the daily full test of main covers it\), hand in; that merge needs no new review unless it conflicted: then code-review only your resolution once/,
			);
		});

		test("with a fox-sync remote the runner fetches it and compares with fox-sync/main, even when the local main is not behind [FOX-33 AC1]", async () => {
			const up = join(ctx.tmp, "keep-up-upstream");
			execFileSync("git", ["clone", "-q", repo, up]);
			await commit(up, "upstream.txt", "deployed elsewhere");
			// The branch has the local main, not what fox-sync has.
			git(a.wtPath, "merge", "-q", "--no-edit", "main");
			git(repo, "remote", "add", "fox-sync", up);
			try {
				await assert.rejects(
					ticketCall(sock(), a.token, "status", { status: "review" }),
					(e: Error) => {
						assert.match(
							e.message,
							/does not contain the current base fox-sync\/main/,
						);
						assert.match(
							e.message,
							/merge fox-sync\/main into your branch first/,
						);
						return true;
					},
				);
				assert.equal(tickets.get(a.id)?.status, "running");
			} finally {
				git(repo, "remote", "remove", "fox-sync");
			}
		});

		test("after merging the moved base, the hand-in succeeds with no new e2e run recorded [FOX-70 AC1]", async () => {
			const head = git(a.wtPath, "rev-parse", "HEAD");
			const e2eBefore = tickets.get(a.id)?.tests.e2e;
			await ticketCall(sock(), a.token, "status", { status: "review" });
			assert.deepEqual(tickets.get(a.id)?.tests.e2e, e2eBefore);
			const t = tickets.get(a.id);
			assert.equal(t?.status, "review");
			assert.deepEqual(
				{ ...t?.delivery, at: undefined },
				{ branch: a.branch, head, at: undefined },
			);
		});

		test("after a 驗收 that failed on a merge conflict, 退回重做 sends a brief for a small fix only: merge the base, resolve, ticket test unit (no e2e), one review of the resolution, progress note, hand in; no simplify, no full review rounds [FOX-70 AC2]", async () => {
			const baseHead = await commit(repo, "feature.txt", "main side");
			const acc = await ctx.device.command("ticket.accept", { ticket: a.id });
			assert.equal(acc.ok, true, acc.error ?? "");
			assert.match(await acceptFailed(a.id), /conflicted/);
			assert.equal(tickets.get(a.id)?.status, "review");
			// The base checkout did not change.
			assert.equal(git(repo, "rev-parse", "HEAD"), baseHead);
			assert.equal(git(repo, "status", "--porcelain"), "");

			await sendBack(a.id, a.sid);
			const brief = await backBrief(a.sid, 1);
			assert.match(
				brief,
				/^Quick Brown Fox ticket FOX-\d+ \(Keep up\) is back/,
			);
			assert.match(brief, /conflict fix only/);
			assert.match(brief, /merging this branch into main conflicted/);
			assert.match(brief, /git merge main/);
			assert.match(brief, /resolve the conflicts/);
			const steps = brief.slice(brief.indexOf("conflict fix only"));
			assert.match(
				steps,
				/1\. Merge the base into this branch: git merge main; resolve the conflicts[^\n]*\n2\. Run "\$FOX_RUNNER_BIN" ticket test unit; it must pass[^\n]*\n3\. Review the conflict resolution once[^\n]*\n4\. Post a short ticket progress note[^\n]*\n5\. Hand in again with "\$FOX_RUNNER_BIN" ticket status review/,
			);
			// FOX-191: main's own failures do not hold up a conflict fix.
			assert.match(
				steps,
				/fails on main too\): record it with ticket followup, report no blocker/,
			);
			assert.doesNotMatch(brief, /ticket test e2e|both tests/);
			assert.match(brief, /git show --remerge-diff/);
			assert.match(
				brief,
				/code-review once, effort medium \(args "medium main\.\.\.HEAD": .*this ticket's own diff against the new base/,
			);
			assert.match(brief, /ticket status review/);
			assert.match(brief, /No simplify and no review loop/);
			assert.doesNotMatch(brief, /whole flow once more/);
			// The rules say the same for a conflict come-back.
			assert.match(
				await lastSystemPrompt(a.sid),
				/If Accept failed on a merge conflict and the owner sent it back, the brief says it is a conflict fix: do only what it lists \(merge the base into your branch, resolve the conflicts, ticket test unit passing \(no e2e\), one code-review .*no simplify and no review loop/,
			);
			await idle(a.sid);
		});

		test("the small fix handed in again is accepted: one squash commit into main, and the deploy runs [FOX-33 AC5]", async () => {
			assert.throws(() => git(a.wtPath, "merge", "-q", "--no-edit", "main"));
			await writeFile(
				join(a.wtPath, "feature.txt"),
				"ticket side + main side\n",
			);
			git(a.wtPath, "add", ".");
			git(a.wtPath, "commit", "-q", "--no-edit");
			const head = git(a.wtPath, "rev-parse", "HEAD");
			await ticketCall(sock(), a.token, "status", { status: "review" });
			assert.equal(tickets.get(a.id)?.delivery?.head, head);

			const prev = git(repo, "rev-parse", "HEAD");
			const acc = await ctx.device.command("ticket.accept", { ticket: a.id });
			assert.equal(acc.ok, true, acc.error ?? "");
			await waitFor(
				() => tickets.get(a.id)?.status === "done",
				"ticket done after 驗收",
				15_000,
			);
			assert.equal(
				git(repo, "log", "-1", "--format=%s"),
				`FOX-${a.id}: Keep up`,
			);
			assert.equal(git(repo, "rev-list", "--count", `${prev}..HEAD`), "1");
			assert.equal(git(repo, "log", "-1", "--format=%P"), prev);
			assert.match(
				git(repo, "log", "-1", "--format=%B"),
				new RegExp(`Fox-Head: ${head}$`),
			);
			assert.equal(
				(await readFile(join(repo, "feature.txt"), "utf8")).trim(),
				"ticket side + main side",
			);
			assert.equal((await readFile(marker, "utf8")).trim(), `ticket ${a.id}`);
		});

		test("a ticket sent back for any other reason (plain 退回重做, or a 驗收 that failed without a conflict) still gets the whole flow [FOX-33 AC4]", async () => {
			const b = await startTicket("Full flow");
			await commit(b.wtPath, "b.txt", "b");
			await ticketCall(sock(), b.token, "status", { status: "review" });
			await sendBack(b.id, b.sid);
			const plain = await backBrief(b.sid, 1);
			assert.doesNotMatch(plain, /conflict fix/);
			assert.match(
				plain,
				/Before handing in again, go through the whole flow once more: simplify, then the review loop again/,
			);
			await idle(b.sid);

			// 驗收 refused on a dirty checkout: not a conflict.
			await ticketCall(sock(), b.token, "status", { status: "review" });
			await writeFile(join(repo, "stray.txt"), "x\n");
			try {
				await ctx.device.command("ticket.accept", { ticket: b.id });
				assert.doesNotMatch(await acceptFailed(b.id), /conflicted/);
			} finally {
				await rm(join(repo, "stray.txt"));
			}
			await sendBack(b.id, b.sid);
			const other = await backBrief(b.sid, 2);
			assert.doesNotMatch(other, /conflict fix/);
			assert.match(other, /whole flow once more: simplify/);
			const rules = await lastSystemPrompt(b.sid);
			assert.match(
				rules,
				/Any other come-back: before handing in again, go through the whole flow once more: simplify, then the review loop again with a fresh limit \(the fix count starts at 0\)/,
			);
			assert.match(rules, /before the first review, run simplify once/);
			await idle(b.sid);
			await ctx.device.command("session.close", { sessionId: b.sid });
		});

		test("back after a hand-in (退回重做, or a blocker answered) the brief asks for the same review loop with the fix count from 0; stopped in review before any hand-in, 解除卡點 says the same; a conflict fix keeps its one code-review [FOX-64 AC5]", async () => {
			const UNBLOCKED =
				/You had stopped in review \(the fix limit used up, or requirements that conflict\) and the owner answered: first apply the answer \(change what it asks, commit, run unit and e2e\), then go on with the review loop with a fresh limit \(the fix count starts at 0: review first, at most 3 fixes, a review after each\), each review run by a review subagent/;
			const FRESH =
				/Before handing in again, go through the whole flow once more: simplify, then the review loop again over the whole branch against its base with a fresh limit \(the fix count starts at 0: review first, at most 3 fixes, a review after each\), each review run by a review subagent, and a new review summary/;
			const c = await startTicket("Fresh limit");
			await commit(c.wtPath, "c.txt", "c");
			await ticketCall(sock(), c.token, "status", { status: "review" });
			await sendBack(c.id, c.sid);
			assert.match(await backBrief(c.sid, 1), FRESH);
			await idle(c.sid);
			// Back at work, it stops at the review limit; the owner answers.
			await ticketCall(sock(), c.token, "blocker", {
				where: "review",
				need: "(b) x.ts: y",
			});
			assert.equal(tickets.get(c.id)?.status, "blocked");
			await sendBack(c.id, c.sid);
			const answered = await backBrief(c.sid, 2);
			assert.match(answered, UNBLOCKED);
			assert.doesNotMatch(answered, /simplify/);
			await idle(c.sid);
			await ctx.device.command("session.close", { sessionId: c.sid });

			// Never handed in: stopped in review, then 解除卡點.
			const d = await startTicket("Stopped in review");
			await ticketCall(sock(), d.token, "blocker", {
				where: "review",
				need: "(a) AC1 vs AC2",
			});
			await sendBack(d.id, d.sid);
			const unblocked = await backBrief(d.sid, 1);
			assert.match(unblocked, UNBLOCKED);
			assert.doesNotMatch(unblocked, /conflict fix/);
			await idle(d.sid);
			await ctx.device.command("session.close", { sessionId: d.sid });

			// The conflict fix (#33 AC3's) is unchanged: one code-review, no loop.
			const conflict = await backBrief(a.sid, 1);
			assert.match(conflict, /conflict fix only/);
			assert.match(
				conflict,
				/Review the conflict resolution once, through a review subagent \(.*\): it runs code-review once/,
			);
			assert.match(conflict, /No simplify and no review loop/);
			assert.doesNotMatch(conflict, /fix count|fresh limit/);
		});

		test("a conflict fix's one code-review of the resolution is run by a review subagent, in the foreground [FOX-69 AC5]", async () => {
			const conflict = await backBrief(a.sid, 1);
			assert.match(conflict, /conflict fix only/);
			assert.match(
				conflict,
				/3\. Review the conflict resolution once, through a review subagent \(in the foreground\): it runs code-review once, effort medium \(args "medium main\.\.\.HEAD"/,
			);
			assert.match(
				conflict,
				/The subagent reports the findings and changes nothing; fix what the review confirms in the resolution yourself/,
			);
			// Still one review, no loop.
			assert.match(conflict, /No simplify and no review loop/);
		});
	});

	describe("a canonical copy (fox-sync): the hand-in is pushed there, 驗收 reads it from there, pushes the base and deletes the branch", () => {
		before(quietNova);
		let repo: string;
		let up: string;
		const { sock, git, commit, startTicket, acceptFailed } = acceptKit(
			ctx,
			() => repo,
		);

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = listed(join(ctx.tmp, "canon-repo"));
			up = join(ctx.tmp, "canon-up.git");
			await mkdir(repo, { recursive: true });
			git(repo, "init", "-q", "-b", "main");
			git(repo, "config", "user.name", "t");
			git(repo, "config", "user.email", "t@example.invalid");
			await writeFile(join(repo, "a.txt"), "base\n");
			git(repo, "add", ".");
			git(repo, "commit", "-qm", "init");
			execFileSync("git", ["clone", "-q", "--bare", repo, up]);
			git(repo, "remote", "add", "fox-sync", up);
			git(repo, "fetch", "-q", "fox-sync");
		});

		test("a failed push refuses the hand-in (still running); then it hands in onto fox-sync, and 驗收 pushes main and deletes the branch there", async () => {
			const a = await startTicket("Canon");
			const head = await commit(a.wtPath, "b.txt", "ticket side");
			git(
				repo,
				"remote",
				"set-url",
				"--push",
				"fox-sync",
				join(ctx.tmp, "gone"),
			);
			try {
				await assert.rejects(
					ticketCall(sock(), a.token, "status", { status: "review" }),
					/cannot hand in: git push fox-sync .* failed/,
				);
			} finally {
				git(repo, "remote", "set-url", "--push", "fox-sync", up);
			}
			assert.equal(tickets.get(a.id)?.status, "running");
			await ticketCall(sock(), a.token, "status", { status: "review" });
			assert.equal(git(up, "rev-parse", a.branch), head);

			// The push of main is refused once: 驗收 fails, no deploy, the
			// squash comes off main again (FOX-68: never left unpushed, or the
			// other runner's 驗收 would make main diverge); pressing again
			// squashes and pushes it.
			git(
				repo,
				"remote",
				"set-url",
				"--push",
				"fox-sync",
				join(ctx.tmp, "gone"),
			);
			try {
				const acc = await ctx.device.command("ticket.accept", { ticket: a.id });
				assert.equal(acc.ok, true, acc.error ?? "");
				assert.match(
					await acceptFailed(a.id),
					/^Accept failed: push of main to fox-sync failed.*squash was taken off the local main; nothing merged.*pressing Accept again squashes and pushes anew/,
				);
			} finally {
				git(repo, "remote", "set-url", "--push", "fox-sync", up);
			}
			assert.equal(
				git(repo, "rev-parse", "main"),
				git(up, "rev-parse", "main"),
				"main as fox-sync has it",
			);
			assert.equal(tickets.get(a.id)?.status, "review");
			const again = await waitFor(async () => {
				const r = await ctx.device.command("ticket.accept", { ticket: a.id });
				return /already/.test(r.error ?? "") ? undefined : r;
			}, "second 驗收 taken");
			assert.equal(again.ok, true, again.error ?? "");
			await waitFor(
				() => tickets.get(a.id)?.status === "done",
				"ticket done",
				15_000,
			);
			assert.equal(
				git(up, "rev-parse", "main"),
				git(repo, "rev-parse", "main"),
			);
			assert.match(
				git(up, "log", "-1", "--format=%B", "main"),
				new RegExp(`Fox-Head: ${head}$`),
			);
			assert.equal(git(up, "branch", "--list", a.branch), "");
			assert.ok(
				tickets
					.events(a.id)
					.some((e) =>
						/pushed to fox-sync; the repo settings are not signed, nothing deployed/.test(
							e.text,
						),
					),
			);
		});
	});

	describe("a 驗收 that hits a merge conflict sends the ticket back by itself, with a grant signed on that press (#35)", () => {
		before(quietNova);
		let repo: string;
		const { sock, git, commit, idle, backBrief, startTicket, acceptFailed } =
			acceptKit(ctx, () => repo);
		const page = async () => (await ticketsPage()).page;
		/** A ticket handed in on feature.txt, and main changed the same line since. */
		const conflicting = async (title: string) => {
			const t = await startTicket(title);
			await commit(t.wtPath, "feature.txt", `${title}: ticket side`);
			await ticketCall(sock(), t.token, "status", { status: "review" });
			const baseHead = await commit(repo, "feature.txt", `${title}: main side`);
			return { ...t, baseHead };
		};
		/** A ticket handed in with a file nobody else touches. */
		const clean = async (title: string) => {
			const t = await startTicket(title);
			await commit(t.wtPath, `${t.id}.txt`, title);
			await ticketCall(sock(), t.token, "status", { status: "review" });
			return t;
		};
		/** ticket.accept, once the runner has finished the previous 驗收 of it. */
		const accept = (body: CommandBodies["ticket.accept"]) =>
			waitFor(async () => {
				const r = await ctx.device.command("ticket.accept", body);
				return r.ok || !/already being accepted/.test(r.error ?? "")
					? r
					: undefined;
			}, "ticket.accept taken");
		const grantFor = (id: number) =>
			ctx.device.conflictGrant(tickets.get(id) as Ticket);
		const used = async () =>
			JSON.parse(
				await readFile(join(ctx.paths.stateDir, "used-auths.json"), "utf8"),
			) as Record<string, { ticket: number }>;
		/** The grant stored on the ticket as if the hub had moved it to ready with it; a start is refused. */
		const startRefused = async (
			id: number,
			grant: Awaited<ReturnType<typeof grantFor>>,
		) => {
			tamper(id, (t) => {
				t.status = "ready";
				t.authorization = grant as unknown as Ticket["authorization"];
			});
			const n = await sessionCount();
			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "go",
				ticket: id,
			});
			assert.equal(ack.ok, false, "the start is refused");
			assert.equal(await sessionCount(), n, "no session created");
			const t = tickets.get(id);
			assert.equal(t?.status, "blocked");
			assert.equal(t?.blocker?.where, "Start authorization");
			assert.equal(t?.authorization, undefined);
			return t;
		};
		const noReturn = (id: number) =>
			assert.ok(
				!tickets
					.events(id)
					.some((e) => e.kind === "status" && /^review → ready/.test(e.text)),
				"not sent back",
			);

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = listed(join(ctx.tmp, "conflict-return-repo"));
			await mkdir(repo, { recursive: true });
			git(repo, "init", "-q", "-b", "main");
			// The runner's squash runs git merge, which wants an identity:
			// the repo's own, not the machine's (a host may have none).
			git(repo, "config", "user.name", "t");
			git(repo, "config", "user.email", "t@example.invalid");
			await writeFile(join(repo, "feature.txt"), "base\n");
			git(repo, "add", ".");
			git(repo, "commit", "-qm", "init");
		});

		test("驗收 on a conflict: the merge is aborted, main unchanged, and with nobody pressing anything (auto-start paused) the same session gets #33's small-fix brief; the log says it was sent back on a conflict and names the files [FOX-35 AC1]", async () => {
			const a = await conflicting("Return me");
			await setAutoStart(false);
			try {
				const grant = await grantFor(a.id);
				const acc = await accept({
					ticket: a.id,
					conflictAuth: grant,
				});
				assert.equal(acc.ok, true, acc.error ?? "");
				await waitFor(
					() => tickets.get(a.id)?.status === "running",
					"running again without a press",
					15_000,
				);
				assert.equal(git(repo, "rev-parse", "HEAD"), a.baseHead);
				assert.equal(git(repo, "status", "--porcelain"), "");
				assert.deepEqual(tickets.get(a.id)?.sessions, [a.sid]);
				const brief = await backBrief(a.sid, 1);
				assert.match(brief, /conflict fix only/);
				assert.match(brief, /git merge main/);
				assert.match(brief, /No simplify and no review loop/);
				const events = tickets.events(a.id);
				const back = events.find(
					(e) => e.kind === "status" && /^review → ready/.test(e.text),
				);
				assert.equal(back?.by, "runner");
				assert.match(
					back?.text ?? "",
					/^review → ready: Accept: merge into main conflicted, cancelled.*conflicting files: feature\.txt.*goes back to its session/,
				);
				// The grant is spent: the one start it allowed has happened.
				assert.equal((await used())[grant.id]?.ticket, a.id);
				await idle(a.sid);
			} finally {
				await setAutoStart(false);
			}
		});

		test("pressing 驗收（merge＋部署） in the 工單 tab signs the grant with it: a conflict comes back to the same session by itself [FOX-35 AC1]", async () => {
			await setAutoStart(false);
			try {
				const b = await conflicting("Return me from the page");
				const p = await page();
				await openTicket(p, b.id);
				await button(ticketDetail(p), "Accept (merge + deploy)").click();
				await waitFor(
					() => tickets.get(b.id)?.status === "running",
					"running again after the page's 驗收",
					15_000,
				);
				assert.equal(git(repo, "rev-parse", "HEAD"), b.baseHead);
				assert.match(await backBrief(b.sid, 1), /conflict fix only/);
				assert.ok(
					tickets
						.events(b.id)
						.some(
							(e) =>
								e.by === "runner" &&
								/^review → ready: .*feature\.txt/.test(e.text),
						),
				);
				await idle(b.sid);
			} finally {
				await setAutoStart(false);
			}
		});

		test("NOVA at its limit 1 with its quota gate shut: a 驗收 conflict return still starts at once and counts (執行中 2／1); nothing new goes to NOVA until it is under its limit [FOX-54 AC10]", async () => {
			const holds = async (f: () => boolean, what: string) => {
				for (const end = Date.now() + 700; Date.now() < end; ) {
					assert.ok(f(), what);
					await new Promise((r) => setTimeout(r, 20));
				}
			};
			/** NOVA's claude reports this 5h use (a plain session's fake RATE line). */
			const use = async (five: number) => {
				const ack = await ctx.device.command("session.create", {
					cwd: repo,
					prompt: `RATE ${five} 0.1 600 600000`,
				});
				assert.equal(ack.ok, true, ack.error ?? "");
				const { sessionId } = ack.result as { sessionId: string };
				await idle(sessionId);
				await ctx.device.command("session.close", { sessionId });
			};
			const novaRow = async () => {
				const p = await page();
				return (await runnerRows(p)).find((r) => !r.rho)?.text ?? "";
			};
			freeNova(); // earlier returns in this group still run
			const a = await conflicting("AC10 return");
			ctx.relay.setLimits({ nova: 1, rho: 1 });
			// Another ticket runs on NOVA: it is full (limit 1).
			const other = tickets.create(
				{ title: "AC10 在跑", repo, story: "s", acceptance: ["a"] },
				"user",
			).id;
			tamper(other, (t) => {
				t.status = "running";
				t.ranOn = "nova";
			});
			ctx.relay.ticketChanged(other);
			await use(0.85);
			await waitFor(
				() => ctx.device.runner("nova")?.quota?.ok === false,
				"NOVA's gate shut",
			);
			await setAutoStart(true);
			const next = tickets.create(
				{ title: "AC10 下一張", repo, story: "s", acceptance: ["a"] },
				"user",
			).id;
			await approve(next);
			try {
				const acc = await accept({
					ticket: a.id,
					conflictAuth: await grantFor(a.id),
				});
				assert.equal(acc.ok, true, acc.error ?? "");
				await waitFor(
					() => tickets.get(a.id)?.status === "running",
					"the return started at once",
					15_000,
				);
				assert.deepEqual(tickets.get(a.id)?.sessions, [a.sid]);
				assert.match(await backBrief(a.sid, 1), /conflict fix only/);
				assert.equal(
					tickets
						.list()
						.filter((t) => t.status === "running" && t.ranOn === "nova").length,
					2,
				);
				await reloadTickets(await page());
				await waitFor(
					async () => (await novaRow()).includes("running 2/1"),
					"執行中 2／1",
				);
				// Gate open again; still over its limit, then at it: nothing new.
				await use(0);
				await waitFor(
					() => ctx.device.runner("nova")?.quota?.ok === true,
					"gate open",
				);
				await holds(
					() => tickets.get(next)?.status === "ready",
					"2 of 1: next waits",
				);
				tamper(other, (t) => {
					t.status = "review";
				});
				ctx.relay.ticketChanged(other);
				await holds(
					() => tickets.get(next)?.status === "ready",
					"1 of 1: next waits",
				);
				await idle(a.sid);
				// Out of running (its hand-in would want main merged first).
				tamper(a.id, (t) => {
					t.status = "review";
				});
				ctx.relay.ticketChanged(a.id);
				const sid = await waitFor(
					() =>
						tickets.get(next)?.status === "running" &&
						tickets.get(next)?.sessions.at(-1),
					"under the limit: next starts on NOVA",
					15_000,
				);
				await idle(sid);
				await ctx.device.command("session.close", { sessionId: sid });
			} finally {
				for (const id of [a.id, other, next])
					if (!["done", "cancelled"].includes(tickets.get(id)?.status ?? ""))
						tickets.setStatusByUser(id, "cancelled");
				ctx.relay.setLimits(ROOMY);
				await use(0);
				await setAutoStart(false);
			}
		});

		test("驗收 without a conflict: merged and done; the grant sent with it is spent, and a start with it later is refused [FOX-35 AC2]", async () => {
			const c = await clean("Merge me");
			const grant = await grantFor(c.id);
			const acc = await accept({
				ticket: c.id,
				conflictAuth: grant,
			});
			assert.equal(acc.ok, true, acc.error ?? "");
			await waitFor(
				() => tickets.get(c.id)?.status === "done",
				"done after 驗收",
				15_000,
			);
			assert.ok(grant.id in (await used()), "spent");
			noReturn(c.id);
			const t = await startRefused(c.id, grant);
			assert.match(t?.blocker?.need ?? "", /conflict grant/);
		});

		test("a grant used outside its own 驗收 is refused: on another ticket, sent again with a later 驗收, stored back on the ticket; nothing starts [FOX-35 AC3]", async () => {
			const d = await conflicting("Grant d");
			const e = await clean("Grant e");
			const gd = await grantFor(d.id);
			// Another ticket's 驗收 cannot carry it.
			const other = await accept({
				ticket: e.id,
				conflictAuth: gd,
			});
			assert.equal(other.ok, false);
			assert.match(other.error ?? "", /another ticket|別張/);
			assert.equal(tickets.get(e.id)?.status, "review");

			// A 驗收 of d that fails for another reason spends it…
			await writeFile(join(repo, "stray.txt"), "x\n");
			try {
				const first = await accept({
					ticket: d.id,
					conflictAuth: gd,
				});
				assert.equal(first.ok, true, first.error ?? "");
				assert.match(await acceptFailed(d.id), /uncommitted changes/);
			} finally {
				await rm(join(repo, "stray.txt"));
			}
			await waitFor(async () => gd.id in (await used()), "spent");
			// …so a later 驗收 that sends it again (and conflicts) leaves d in review.
			const n = tickets.events(d.id).length;
			const again = await accept({
				ticket: d.id,
				conflictAuth: gd,
			});
			assert.equal(again.ok, true, again.error ?? "");
			const note = await waitFor(
				() =>
					tickets
						.events(d.id)
						.slice(n)
						.find((x) => /^Accept failed: /.test(x.text))?.text,
				"the second 驗收's note",
				15_000,
			);
			assert.match(note, /conflicted/);
			assert.match(note, /the conflict grant was already used/);
			assert.equal(tickets.get(d.id)?.status, "review");
			noReturn(d.id);
			assert.equal(git(repo, "status", "--porcelain"), "");

			// Stored as a grant on another ticket, or back on its own: refused.
			await startRefused(e.id, gd);
			await startRefused(d.id, gd);
		});

		test("a 驗收 that fails for anything but a conflict (branch moved since the hand-in, dirty checkout) leaves the ticket in review, as before [FOX-35 AC4]", async () => {
			const f = await conflicting("Not a conflict");
			// The branch moved after the hand-in.
			await commit(f.wtPath, "later.txt", "after hand-in");
			let acc = await accept({
				ticket: f.id,
				conflictAuth: await grantFor(f.id),
			});
			assert.equal(acc.ok, true, acc.error ?? "");
			assert.match(await acceptFailed(f.id), /changed after the hand-in/);
			assert.equal(tickets.get(f.id)?.status, "review");
			noReturn(f.id);

			const g = await clean("Dirty checkout");
			await writeFile(join(repo, "stray.txt"), "x\n");
			try {
				acc = await accept({
					ticket: g.id,
					conflictAuth: await grantFor(g.id),
				});
				assert.equal(acc.ok, true, acc.error ?? "");
				assert.match(await acceptFailed(g.id), /uncommitted changes/);
			} finally {
				await rm(join(repo, "stray.txt"));
			}
			assert.equal(tickets.get(g.id)?.status, "review");
			noReturn(g.id);
			assert.equal(tickets.get(g.id)?.sessions.length, 1);
		});
	});

	describe("review tickets get a merge forecast when the base moves on (#34)", () => {
		before(quietNova);
		let repo: string;
		const { sock, git, commit, idle, startTicket, sendBack } = acceptKit(
			ctx,
			() => repo,
		);
		/** a moves main on; b changed the same line as a; c touches its own file. */
		let a: Awaited<ReturnType<typeof startTicket>>;
		let b: Awaited<ReturnType<typeof startTicket>>;
		let c: Awaited<ReturnType<typeof startTicket>>;
		let mainHead: string;
		let refsBefore: string;
		/** Every ref but main and a's branch (gone once a is done). */
		const refs = () =>
			git(repo, "for-each-ref", "--format=%(refname) %(objectname)")
				.split("\n")
				.filter(
					(l) =>
						!l.startsWith("refs/heads/main ") &&
						!l.startsWith(`refs/heads/${a.branch} `),
				)
				.join("\n");
		const handIn = async (t: { id: number; token: string }) =>
			ticketCall(sock(), t.token, "status", { status: "review" });
		/** The check stored on the ticket once it is for `baseHead`. */
		const checked = (id: number, baseHead: string) =>
			waitFor(
				() => {
					const m = tickets.get(id)?.mergeCheck;
					return m?.baseHead === baseHead && m;
				},
				`ticket ${id} checked against ${baseHead.slice(0, 8)}`,
				15_000,
			);
		const warning = (p: Page) => ticketDetail(p).locator(".merge-conflict");
		const rowWarning = (p: Page, id: number) =>
			ticketRow(p, id).locator("fox-tag[solid]", { hasText: "Conflicts" });

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = listed(join(ctx.tmp, "forecast-repo"));
			await mkdir(repo, { recursive: true });
			git(repo, "init", "-q", "-b", "main");
			// The runner's squash wants a git identity: the repo's own.
			git(repo, "config", "user.name", "t");
			git(repo, "config", "user.email", "t@example.invalid");
			await writeFile(join(repo, "feature.txt"), "base\n");
			await writeFile(join(repo, "other.txt"), "base\n");
			git(repo, "add", ".");
			git(repo, "commit", "-qm", "init");
			a = await startTicket("Forecast first");
			await commit(a.wtPath, "feature.txt", "a side");
			await handIn(a);
			b = await startTicket("Forecast conflicting");
			await commit(b.wtPath, "feature.txt", "b side");
			await commit(b.wtPath, "other.txt", "b side");
			await handIn(b);
			c = await startTicket("Forecast clean");
			await commit(c.wtPath, "own.txt", "c side");
			await handIn(c);
			refsBefore = refs();
			const acc = await ctx.device.command("ticket.accept", { ticket: a.id });
			assert.equal(acc.ok, true, acc.error ?? "");
			await waitFor(
				() => tickets.get(a.id)?.status === "done",
				"a done after 驗收",
				15_000,
			);
			mainHead = git(repo, "rev-parse", "HEAD");
		});

		test("after a's 驗收 moves main on, b (same line of feature.txt) is stored as conflicting on feature.txt only; main's checkout, index and other refs are untouched [FOX-34 AC1]", async () => {
			const m = await checked(b.id, mainHead);
			assert.deepEqual(m.files, ["feature.txt"]);
			assert.equal(m.head, tickets.get(b.id)?.delivery?.head);
			assert.equal(m.base, "main");
			assert.equal(tickets.get(b.id)?.status, "review");
			assert.equal(git(repo, "rev-parse", "HEAD"), mainHead);
			assert.equal(git(repo, "status", "--porcelain"), "");
			assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "main");
			assert.ok(
				!existsSync(join(repo, ".git", "MERGE_HEAD")),
				"no merge in progress",
			);
			assert.equal(refs(), refsBefore, "no other ref written");
		});

		test("the 工單 tab: b's detail says 會衝突 with feature.txt, and its list row has the 會衝突 mark [FOX-34 AC1]", async () => {
			await checked(b.id, mainHead);
			const p = (await ticketsPage()).page;
			await openTicket(p, b.id);
			await waitFor(
				async () => (await warning(p).count()) > 0,
				"會衝突 in b's detail",
			);
			const text = (await warning(p).textContent()) ?? "";
			assert.match(text, /Conflicts/);
			assert.match(text, /feature\.txt/);
			assert.doesNotMatch(text, /other\.txt/);
			assert.match(
				(await rowWarning(p, b.id).textContent()) ?? "",
				/^Conflicts$/,
			);
		});

		test("c, which still merges cleanly, is checked against the new main and shows no warning [FOX-34 AC2]", async () => {
			const m = await checked(c.id, mainHead);
			assert.deepEqual(m.files, []);
			const p = (await ticketsPage()).page;
			await openTicket(p, c.id);
			assert.equal(await warning(p).count(), 0);
			assert.equal(await rowWarning(p, c.id).count(), 0);
			assert.match(
				(await ticketDetail(p).textContent()) ?? "",
				/Accept \(merge \+ deploy\)/,
			);
		});

		test("b sent back, merges main, resolves feature.txt and hands in again: the warning is gone from the ticket, its detail and its row [FOX-34 AC4]", async () => {
			assert.deepEqual((await checked(b.id, mainHead)).files, ["feature.txt"]);
			await sendBack(b.id, b.sid);
			await idle(b.sid);
			assert.throws(() => git(b.wtPath, "merge", "-q", "--no-edit", "main"));
			await writeFile(join(b.wtPath, "feature.txt"), "a and b\n");
			git(b.wtPath, "add", "feature.txt");
			git(b.wtPath, "commit", "-q", "--no-edit");
			await handIn(b);
			const head = tickets.get(b.id)?.delivery?.head as string;
			assert.equal(head, git(b.wtPath, "rev-parse", "HEAD"));
			const m = await waitFor(() => {
				const x = tickets.get(b.id)?.mergeCheck;
				return x?.head === head && x;
			}, "b checked again after the hand-in");
			assert.deepEqual(m.files, []);
			assert.equal(git(repo, "rev-parse", "HEAD"), mainHead);
			const p = (await ticketsPage()).page;
			await openTicket(p, b.id);
			assert.equal(await warning(p).count(), 0);
			assert.equal(await rowWarning(p, b.id).count(), 0);
		});
	});

	describe("驗收 squashes the ticket into one commit on main (#41)", () => {
		before(quietNova);
		let repo: string;
		let marker: string;
		let failFlag: string;
		const { sock, git, commit, idle, startTicket, acceptFailed } = acceptKit(
			ctx,
			() => repo,
		);
		/** ticket.accept, once the runner has finished the previous 驗收 of it. */
		const accept = (ticket: number) =>
			waitFor(async () => {
				const r = await ctx.device.command("ticket.accept", { ticket });
				return r.ok || !/already being accepted/.test(r.error ?? "")
					? r
					: undefined;
			}, "ticket.accept taken");
		const done = (id: number) =>
			waitFor(
				() => tickets.get(id)?.status === "done",
				"ticket done after 驗收",
				15_000,
			);
		const deploys = async (id: number) =>
			(await readFile(marker, "utf8").catch(() => ""))
				.split("\n")
				.filter((l) => l === `ticket ${id}`).length;
		const gone = (path: string, branch: string) =>
			waitFor(
				async () => !existsSync(path) && !git(repo, "branch", "--list", branch),
				`worktree and branch ${branch} removed`,
			);
		/** A squash commit's message: title, the branch's commit messages, trailers. */
		const message = (
			id: number,
			title: string,
			head: string,
			commits: string[],
		) =>
			[
				`FOX-${id}: ${title}`,
				...commits,
				`Fox-Ticket: ${id}\nFox-Head: ${head}`,
			].join("\n\n");

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = listed(join(ctx.tmp, "squash-repo"));
			marker = join(ctx.tmp, "squash-deployed");
			failFlag = join(ctx.tmp, "squash-deploy-fails");
			await mkdir(repo, { recursive: true });
			git(repo, "init", "-q", "-b", "main");
			// The runner's squash wants a git identity: the repo's own.
			git(repo, "config", "user.name", "t");
			git(repo, "config", "user.email", "t@example.invalid");
			await deployScript(
				repo,
				`echo "ticket $FOX_TICKET" >> ${JSON.stringify(marker)}\nif [ -e ${JSON.stringify(failFlag)} ]; then echo boom; exit 3; fi\n`,
			);
			await writeFile(join(repo, "feature.txt"), "base\n");
			git(repo, "add", ".");
			git(repo, "commit", "-qm", "init");
		});

		test("a clean 驗收 adds one single-parent commit to main: title「FOX-N: <title>」, the branch's commit messages and the two trailers, the tree of the branch merged in; the deploy runs and the worktree and branch are removed [FOX-41 AC1]", async () => {
			const t = await startTicket("Squash me");
			await commit(t.wtPath, "one.txt", "first");
			await commit(t.wtPath, "two.txt", "second");
			const head = await commit(t.wtPath, "one.txt", "first, refactored");
			await ticketCall(sock(), t.token, "status", { status: "review" });
			// main moved on since the branch forked (no conflict).
			const before = await commit(repo, "other.txt", "main moved");
			const merged = git(repo, "merge-tree", "--write-tree", before, head);

			assert.equal((await accept(t.id)).ok, true);
			await done(t.id);
			assert.equal(git(repo, "rev-list", "--count", `${before}..HEAD`), "1");
			assert.equal(
				git(repo, "rev-list", "--parents", "-n", "1", "HEAD"),
				`${git(repo, "rev-parse", "HEAD")} ${before}`,
				"one parent: the old main",
			);
			assert.equal(
				git(repo, "log", "-1", "--format=%B"),
				message(t.id, "Squash me", head, [
					"one.txt: first",
					"two.txt: second",
					"one.txt: first, refactored",
				]),
			);
			assert.equal(git(repo, "rev-parse", "HEAD^{tree}"), merged);
			assert.equal(git(repo, "status", "--porcelain"), "");
			assert.equal(await deploys(t.id), 1);
			assert.ok(
				tickets
					.events(t.id)
					.some((e) => /review → done: .*squash.*deployed/.test(e.text)),
			);
			await gone(t.wtPath, t.branch);
		});

		test("a squash whose deploy failed: pressing 驗收 again adds no commit to main, only runs the deploy again [FOX-41 AC2]", async () => {
			const t = await startTicket("Deploy twice");
			const head = await commit(t.wtPath, "deploy.txt", "x");
			await ticketCall(sock(), t.token, "status", { status: "review" });
			const before = git(repo, "rev-parse", "HEAD");
			await writeFile(failFlag, "");
			try {
				assert.equal((await accept(t.id)).ok, true);
				assert.match(await acceptFailed(t.id), /the deploy failed/);
			} finally {
				await rm(failFlag);
			}
			assert.equal(tickets.get(t.id)?.status, "review");
			const squashed = git(repo, "rev-parse", "HEAD");
			assert.equal(git(repo, "rev-list", "--count", `${before}..HEAD`), "1");
			assert.equal(
				git(repo, "log", "-1", "--format=%B"),
				message(t.id, "Deploy twice", head, ["deploy.txt: x"]),
			);
			assert.equal(await deploys(t.id), 1);
			// Kept until the 驗收 is done.
			assert.ok(existsSync(t.wtPath));

			assert.equal((await accept(t.id)).ok, true);
			await done(t.id);
			assert.equal(
				git(repo, "rev-parse", "HEAD"),
				squashed,
				"no second commit",
			);
			assert.equal(await deploys(t.id), 2);
			assert.ok(
				tickets
					.events(t.id)
					.some((e) =>
						/review → done: .*is already in main.*deployed/.test(e.text),
					),
			);
			await gone(t.wtPath, t.branch);
		});

		test("after a 驗收, the ticket session's and every worker's worktree and branch are removed (a worker of an older manager run, recorded on the ticket) [FOX-41 AC3]", async () => {
			const t = await startTicket("Heavy one");
			// A hand-started manager's worker, made the ticket's as an older
			// manager run left them (see the ticket's decision D1).
			const mgr = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "plan",
				manager: true,
			});
			assert.equal(mgr.ok, true, mgr.error ?? "");
			const { sessionId: mid } = mgr.result as { sessionId: string };
			const env = (await sessionInit(ctx.device, mid)).foxEnv;
			const w = (await workerCall(sock(), env.FOX_SESSION_TOKEN, "create", {
				prompt: "part",
			})) as { sessionId: string; branch: string; path: string };
			await idle(w.sessionId);
			await commit(w.path, "part.txt", "worker part");
			const metaPath = join(
				ctx.paths.stateDir,
				"sessions",
				w.sessionId,
				"meta.json",
			);
			const meta = JSON.parse(await readFile(metaPath, "utf8"));
			await writeFile(metaPath, JSON.stringify({ ...meta, ticket: t.id }));
			git(t.wtPath, "merge", "-q", "--no-ff", "--no-edit", w.branch);
			const head = await commit(t.wtPath, "lead.txt", "lead part");
			await ticketCall(sock(), t.token, "status", { status: "review" });
			assert.equal(tickets.get(t.id)?.delivery?.head, head);

			assert.equal((await accept(t.id)).ok, true);
			await done(t.id);
			assert.equal(
				git(repo, "log", "-1", "--format=%B"),
				message(t.id, "Heavy one", head, [
					"part.txt: worker part",
					"lead.txt: lead part",
				]),
			);
			await gone(t.wtPath, t.branch);
			await gone(w.path, w.branch);
			await ctx.device.command("session.close", { sessionId: mid });
		});

		test("a 驗收 that conflicts with main: the squash is cancelled, main and the checkout stay as they were, and the ticket stays in review with the conflict note [FOX-41 AC4]", async () => {
			const t = await startTicket("Clash");
			await commit(t.wtPath, "new-file.txt", "added by the ticket");
			await commit(t.wtPath, "feature.txt", "ticket side");
			await ticketCall(sock(), t.token, "status", { status: "review" });
			const before = await commit(repo, "feature.txt", "main side");

			assert.equal((await accept(t.id)).ok, true);
			assert.match(
				await acceptFailed(t.id),
				/^Accept failed: merge into main conflicted, cancelled \(nothing changed\)/,
			);
			assert.equal(tickets.get(t.id)?.status, "review");
			assert.equal(git(repo, "rev-parse", "HEAD"), before);
			assert.equal(git(repo, "status", "--porcelain"), "");
			assert.equal(existsSync(join(repo, "new-file.txt")), false);
			assert.equal(existsSync(join(repo, ".git", "SQUASH_MSG")), false);
			assert.equal(existsSync(join(repo, ".git", "MERGE_HEAD")), false);
			assert.equal(
				(await readFile(join(repo, "feature.txt"), "utf8")).trim(),
				"main side",
			);
			assert.ok(existsSync(t.wtPath), "the ticket's worktree stays");
		});

		/** A commit with a subject and a body (`-m` twice: a blank line between). */
		const commitMsg = async (
			cwd: string,
			file: string,
			subject: string,
			body: string,
		) => {
			await writeFile(join(cwd, file), `${subject}\n`);
			git(cwd, "add", ".");
			git(cwd, "commit", "-q", "-m", subject, "-m", body);
			return git(cwd, "rev-parse", "HEAD");
		};

		test("a 驗收's squash commit is titled 「FOX-<id>: <title>」, the trailers Fox-Ticket and Fox-Head stay its last paragraph, and git log --grep 'FOX-<id>:' finds it [FOX-62 AC5]", async () => {
			const t = await startTicket("Prefixed title");
			const head = await commit(t.wtPath, "prefixed.txt", "x");
			await ticketCall(sock(), t.token, "status", { status: "review" });
			assert.equal((await accept(t.id)).ok, true);
			await done(t.id);
			const sha = git(repo, "rev-parse", "HEAD");
			assert.equal(
				git(repo, "log", "-1", "--format=%s"),
				`FOX-${t.id}: Prefixed title`,
			);
			const body = git(repo, "log", "-1", "--format=%B");
			const paragraphs = body.split("\n\n");
			assert.equal(paragraphs.at(-1), `Fox-Ticket: ${t.id}\nFox-Head: ${head}`);
			assert.equal(
				git(repo, "log", "--grep", `FOX-${t.id}:`, "--format=%H"),
				sha,
			);
			await gone(t.wtPath, t.branch);
		});

		test("the squash commit's body carries the branch's three commit messages (subject and body) oldest first, not its merge of main; interpret-trailers reads only Fox-Ticket and Fox-Head [FOX-62 AC6]", async () => {
			const t = await startTicket("Keep the reasons");
			await commitMsg(
				t.wtPath,
				"r1.txt",
				"First step",
				"Why: the first reason.\nSecond line of it.",
			);
			await commitMsg(
				t.wtPath,
				"r2.txt",
				"Second step",
				"Why: the second reason.",
			);
			// main moves on; the branch merges it in.
			await commit(repo, "main-side.txt", "main moved");
			git(
				t.wtPath,
				"merge",
				"-q",
				"--no-ff",
				"-m",
				"Merge main into the ticket",
				"main",
			);
			const head = await commitMsg(
				t.wtPath,
				"r3.txt",
				"Third step",
				"Why: the third reason.\n\nCo-Authored-By: Someone <someone@example.invalid>",
			);
			await ticketCall(sock(), t.token, "status", { status: "review" });
			assert.equal((await accept(t.id)).ok, true);
			await done(t.id);
			assert.equal(
				git(repo, "log", "-1", "--format=%B"),
				[
					`FOX-${t.id}: Keep the reasons`,
					"First step\n\nWhy: the first reason.\nSecond line of it.",
					"Second step\n\nWhy: the second reason.",
					"Third step\n\nWhy: the third reason.\n\nCo-Authored-By: Someone <someone@example.invalid>",
					`Fox-Ticket: ${t.id}\nFox-Head: ${head}`,
				].join("\n\n"),
			);
			assert.doesNotMatch(
				git(repo, "log", "-1", "--format=%B"),
				/Merge main into the ticket/,
			);
			const trailers = execFileSync(
				"git",
				["-C", repo, "interpret-trailers", "--parse"],
				{ input: git(repo, "log", "-1", "--format=%B"), encoding: "utf8" },
			).trim();
			assert.equal(trailers, `Fox-Ticket: ${t.id}\nFox-Head: ${head}`);
			await gone(t.wtPath, t.branch);
		});

		test("an old-format squash commit 「Ticket #<id>: <title>」 on main counts as in: 驗收 again adds no commit, and the worktree and branch are removed as in base [FOX-62 AC7]", async () => {
			const t = await startTicket("Old format");
			const head = await commit(t.wtPath, "old-format.txt", "x");
			await ticketCall(sock(), t.token, "status", { status: "review" });
			// The squash an older runner made (subject "Ticket #N: …").
			git(repo, "merge", "--squash", "--ff", head);
			git(
				repo,
				"commit",
				"-q",
				"--cleanup=verbatim",
				"-m",
				`Ticket #${t.id}: Old format\n\nFox-Ticket: ${t.id}\nFox-Head: ${head}`,
			);
			const before = git(repo, "rev-parse", "HEAD");
			assert.equal((await accept(t.id)).ok, true);
			await done(t.id);
			assert.equal(git(repo, "rev-parse", "HEAD"), before, "no second squash");
			assert.ok(
				tickets
					.events(t.id)
					.some((e) => /review → done: .*is already in main/.test(e.text)),
			);
			await gone(t.wtPath, t.branch);
		});
	});
}
