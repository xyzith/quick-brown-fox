/**
 * What a ticket session is told: cost and report language, size and weight (#45), ticket ids as FOX-N. A module of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { SessionHistory, SessionInfo } from "@fox/shared";
import { controlSocket } from "../../src/paths.ts";
import { Runner } from "../../src/runner.ts";
import { ticketCall } from "../../src/worker-cli.ts";
import { jwt } from "../fixtures/access.ts";
import { acceptKit, type MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { ticketPromptOf } from "../fixtures/phase-docs.ts";
import { detailSub, openTicket } from "../fixtures/tickets-ui.ts";
import { gitRepo, waitFor } from "../fixtures/util.ts";

export function register(ctx: MainCtx) {
	const {
		CN,
		FAKE,
		REPOS,
		approve,
		listed,
		quietNova,
		restartTo,
		runnerLog,
		startPlanner,
		systemPrompt,
		tickets,
		ticketsPage,
	} = ctx;
	describe("ticket cost and report language", () => {
		before(quietNova);
		const LANG =
			/Write ticket progress notes, decisions and blockers in the language of the ticket spec/;
		let repo: string;
		let ticketId: number;
		let mgr: string;
		const sock = () => controlSocket(ctx.paths);
		const until = async <T>(f: () => T | undefined | false, what: string) => {
			const end = Date.now() + 5000;
			for (;;) {
				const v = await f();
				if (v) return v;
				if (Date.now() > end) throw new Error(`timed out: ${what}`);
				await new Promise((r) => setTimeout(r, 20));
			}
		};
		const initOf = (sessionId: string) =>
			sessionInit(ctx.device, sessionId, 5000);

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = listed(join(ctx.tmp, "cost-repo"));
			await mkdir(repo);
			const git = (...args: string[]) =>
				execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
			git("init", "-q", "-b", "main");
			await writeFile(join(repo, "README"), "x\n");
			git("add", ".");
			git(
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@example.invalid",
				"commit",
				"-qm",
				"init",
			);
			ticketId = tickets.create(
				{
					title: "深色模式",
					repo,
					story: "身為擁有者，我希望有深色模式，晚上看比較舒服。",
					acceptance: ["Given 系統是深色，When 打開 /admin，Then 頁面是深色"],
				},
				"user",
			).id;
			await approve(ticketId);
		});
		after(async () => {
			if (mgr) await ctx.device.command("session.close", { sessionId: mgr });
		});

		test("the session on a Chinese-spec ticket gets the report-language rule in its system prompt [FOX-4 AC15]", async () => {
			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "COST 0.5",
				ticket: ticketId,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			mgr = (ack.result as { sessionId: string }).sessionId;
			const init = await initOf(mgr);
			assert.equal(init.foxEnv.FOX_TICKET, String(ticketId));
			assert.match(ticketPromptOf(init.argv), LANG);
			assert.match(ticketPromptOf(init.argv), /ticket FOX-\d+/);
		});

		test("the ticket shows the total of its session's results, once each, across a resume [FOX-4 AC14]", async () => {
			assert.ok(mgr, "needs the session from the test before");
			await until(() => tickets.get(ticketId)?.costUsd === 0.5, "0.5");
			const send = async (text: string) => {
				const r = await ctx.device.command("session.send", {
					sessionId: mgr,
					text,
				});
				assert.equal(r.ok, true, r.error ?? "");
			};
			await send("COST 0.25");
			await until(() => tickets.get(ticketId)?.costUsd === 0.75, "+ 0.25");

			// Commit in its worktree so close keeps it, then end its claude; the
			// next send resumes it (a new process that, like claude, reports the
			// session's cumulative cost).
			const wt = (
				await ctx.device.request<{ sessions: SessionInfo[] }, "session.list">(
					"session.list",
					{},
				)
			).sessions.find((x) => x.sessionId === mgr)?.worktree;
			assert.ok(wt);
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
			const closed = await ctx.device.command("session.close", {
				sessionId: mgr,
			});
			assert.equal(closed.ok, true, closed.error ?? "");
			await send("COST 0.125");
			await until(
				() => tickets.get(ticketId)?.costUsd === 0.875,
				"+ 0.125 after resume",
			);
			assert.ok(runnerLog.some((l) => l.startsWith(`resume ${mgr}`)));

			// A runner reconnect re-sends the same total: nothing counted twice.
			tickets.setCost(ticketId, 0, "nova");
			const again = new Runner({
				paths: ctx.paths,
				hubUrl: `${ctx.base}/runner/ws`,
				hubHeaders: async () => ({
					"Cf-Access-Jwt-Assertion": await jwt(
						{ common_name: CN },
						"aud-runner",
					),
				}),
				repos: REPOS,
				claude: { bin: process.execPath, prefixArgs: [FAKE] },
				log: (m) => runnerLog.push(m),
				replacedDelayMs: 100,
			});
			await restartTo(again, ctx.device);
			await until(
				() => tickets.get(ticketId)?.costUsd === 0.875,
				"total after reconnect",
			);

			// Sessions cannot set the cost themselves.
			// A resume rotates the token: take the live process's.
			const live = await until(async () => {
				const h = await ctx.device.request<SessionHistory, "session.history">(
					"session.history",
					{ sessionId: mgr, fromSeq: 0 },
				);
				const inits = h.events
					.map((e) => e.event as { foxEnv?: Record<string, string> })
					.filter((e) => e.foxEnv);
				return inits.length >= 2 && inits.at(-1)?.foxEnv?.FOX_SESSION_TOKEN;
			}, "the resumed process's token");
			await assert.rejects(
				ticketCall(sock(), String(live), "cost", { usd: 100 }),
				/counts ticket cost itself/,
			);

			// The web 工單 tab shows it in the ticket's detail; a ticket nothing ran on shows none.
			const fresh = tickets.create(
				{ title: "沒跑過", repo, story: "s", acceptance: [] },
				"user",
			).id;
			const { page } = await ticketsPage();
			await openTicket(page, ticketId);
			await detailSub(page)
				.filter({ hasText: / · cost \$0\.88( · |$)/ })
				.waitFor();
			await openTicket(page, fresh);
			assert.doesNotMatch(
				(await detailSub(page).textContent()) ?? "",
				/· cost \$/,
			);
		});
	});

	describe("ticket size and weight in the prompts (#45)", () => {
		before(quietNova);
		let repo: string;
		const opened: string[] = [];
		/** Tickets this describe made; cancelled after, so none stays running. */
		const made: number[] = [];
		/** Every claude process a session ran (one init per spawn), oldest first. */
		const initsOf = async (sessionId: string) =>
			(
				await ctx.device.request<SessionHistory, "session.history">(
					"session.history",
					{ sessionId, fromSeq: 0 },
				)
			).events
				.map((e) => e.event as { argv?: string[] })
				.filter((e) => e.argv) as { argv: string[] }[];
		/** The system prompt of a session's `n`th claude process. */
		const promptOf = async (sessionId: string, n = 1) =>
			ticketPromptOf(
				(
					await waitFor(async () => {
						const i = await initsOf(sessionId);
						return i.length >= n ? i : undefined;
					}, `claude #${n} of ${sessionId}`)
				)[n - 1].argv,
			);
		/** The line of a prompt (a "- " bullet) that starts with `start`. */
		const rule = (prompt: string, start: string) => {
			const line = prompt.split("\n").find((l) => l.startsWith(`- ${start}`));
			assert.ok(line, `a line starting 「- ${start}」`);
			return line;
		};
		/** The check before building, as the lead and the manager share it. */
		const checkOf = (line: string) =>
			line.replace(/^- Before (building|starting workers), /, "");
		const assertCheck = (line: string) => {
			assert.doesNotMatch(line, /package/i);
			assert.doesNotMatch(line, /rounds/);
			assert.match(line, /every prerequisite ticket it depends on is done/);
			assert.match(line, /report a blocker that names it and stop/);
		};
		let plannerText = "";
		let leadText = "";

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = gitRepo(listed(join(ctx.tmp, "size-repo")));
		});
		after(async () => {
			for (const sessionId of opened)
				await ctx.device.command("session.close", { sessionId });
			for (const id of made) tickets.setStatusByUser(id, "cancelled");
		});

		test("the planner's prompt proposes a split only for a concrete benefit of delivering a part on its own or a booking marked tooBig; not for heavy, a number of criteria or more than one package [FOX-45 AC1]", async () => {
			const p = await startPlanner(repo);
			opened.push(p.sessionId);
			plannerText = systemPrompt(p.argv);
			const split = rule(plannerText, "Propose splitting only when");
			assert.doesNotMatch(split, /heavy/);
			assert.doesNotMatch(split, /\b6\b/);
			assert.doesNotMatch(split, /more than one package/);
			assert.match(
				split,
				/\(a\) delivering a part on its own has a concrete benefit you can name/,
			);
			assert.match(split, /\(b\) bookingSize says tooBig/);
			assert.match(
				split,
				/Put the proposed split in Open questions, with the benefit it brings written out, and let the owner decide/,
			);
			// The rest of the prompt no longer pushes small, per-package tickets.
			assert.doesNotMatch(plannerText, /more than about 6 criteria/);
			assert.doesNotMatch(plannerText, /changes more than one package/);
			assert.doesNotMatch(plannerText, /when a draft would be heavy/);
			assert.match(
				plannerText,
				/a feature that spans several packages is one ticket by default/,
			);
		});

		test("the planner's prompt defines weight without workers: light an ordinary change, heavy risky or wide, and heavy reviews at effort high [FOX-45 AC2]", async () => {
			assert.ok(plannerText, "needs the planner from the test before");
			const weight = rule(plannerText, "Suggest a weight:");
			assert.doesNotMatch(weight, /worker/);
			assert.match(weight, /light \(an ordinary change\)/);
			assert.match(
				weight,
				/heavy \(risky or wide: a protocol or schema change, security or auth, deployment, or touching many files\)/,
			);
			assert.match(
				weight,
				/a heavy ticket's \/code-review runs at effort high/,
			);
			assert.match(weight, /The weight is not a reason to split/);
			assert.doesNotMatch(plannerText, /one worker, small change/);
			assert.doesNotMatch(plannerText, /several workers or risky/);
		});

		test("a started ready ticket's session checks only for unfinished 前提 before building, no cross-package rounds [FOX-45 AC3]", async () => {
			const t = tickets.create(
				{
					title: "check before building",
					repo,
					story: "身為擁有者，我希望開工前檢查前提。",
					acceptance: ["Given 開工，When 讀 prompt，Then 有前提檢查"],
				},
				"user",
			);
			made.push(t.id);
			await approve(t.id);
			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "go",
				ticket: t.id,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const sessionId = (ack.result as { sessionId: string }).sessionId;
			opened.push(sessionId);
			leadText = await promptOf(sessionId);
			assertCheck(rule(leadText, "Before building,"));
			assert.doesNotMatch(leadText, /across packages/);
		});

		test("a manager bound to a ticket gets the same check before building as the ticket session, no rounds of workers across packages [FOX-45 AC4]", async () => {
			assert.ok(leadText, "needs the ticket session from the test before");
			// A manager is bound to a ticket only from before #30 (session.create
			// with a ticket starts a ticket session): a manager whose meta names a
			// ticket, resumed, is what still runs managerPrompt with ticket rules.
			const t = tickets.create(
				{
					title: "old manager",
					repo,
					story: "身為擁有者，我希望舊的 manager 也照同一套檢查。",
					acceptance: ["Given 舊 manager，When 恢復，Then 同一套檢查"],
				},
				"user",
			);
			made.push(t.id);
			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "plan it",
				manager: true,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const mgr = (ack.result as { sessionId: string }).sessionId;
			opened.push(mgr);
			await promptOf(mgr);
			const list = async () =>
				(
					await ctx.device.request<{ sessions: SessionInfo[] }, "session.list">(
						"session.list",
						{},
					)
				).sessions.find((s) => s.sessionId === mgr);
			await waitFor(async () => !(await list())?.busy, "manager idle");
			const closed = await ctx.device.command("session.close", {
				sessionId: mgr,
			});
			assert.equal(closed.ok, true, closed.error ?? "");
			await waitFor(async () => !(await list())?.running, "manager ended");
			const metaPath = join(ctx.paths.stateDir, "sessions", mgr, "meta.json");
			// The runner may still write meta.json for the exit: patch it until
			// the ticket is still there on the next read.
			await waitFor(async () => {
				const meta = JSON.parse(await readFile(metaPath, "utf8"));
				if (meta.ticket === t.id) return true;
				// Atomic, as the runner writes it: a reader never sees half a file.
				await writeFile(
					`${metaPath}.tmp`,
					JSON.stringify({ ...meta, ticket: t.id }),
				);
				await rename(`${metaPath}.tmp`, metaPath);
			}, "the manager's meta names the ticket");
			const sent = await ctx.device.command("session.send", {
				sessionId: mgr,
				text: "go on",
			});
			assert.equal(sent.ok, true, sent.error ?? "");
			const prompt = await promptOf(mgr, 2);
			assert.match(prompt, new RegExp(`ticket FOX-${t.id}\\b`));
			const line = rule(prompt, "Before starting workers,");
			// AC3 checked the lead's line; the manager's is the same check.
			assert.equal(
				checkOf(line),
				checkOf(rule(leadText, "Before building,")),
				"the same standard as the ticket session's",
			);
		});
	});

	describe("ticket ids as FOX-N in what the runner tells sessions", () => {
		before(quietNova);
		let repo: string;
		const {
			sock,
			commit,
			usersOf,
			idle,
			backBrief,
			lastSystemPrompt,
			sendBack,
		} = acceptKit(ctx, () => repo);
		/** No ticket written as "#N" (or "ticket #N", "前提 #N"). */
		const noHashIds = (text: string, what: string) => {
			assert.doesNotMatch(text, /#\d/, `${what}: no #<digits>`);
			assert.doesNotMatch(text, /#N\b/, `${what}: no #N`);
		};

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = gitRepo(listed(join(ctx.tmp, "fox-ref-repo")));
		});

		test("a started ticket's system prompt and brief name it FOX-<id>, its done prerequisite FOX-<dep>; sent back, the come-back brief says FOX-<id> too; the lead rules say the squash keeps the branch's commit messages [FOX-62 AC3]", async () => {
			const dep = tickets.create(
				{ title: "前一步", repo, story: "s", acceptance: ["a"] },
				"user",
			).id;
			tickets.sessionOp(dep, "fox-ref-test", "status", { status: "review" });
			tickets.setStatusByUser(dep, "done");
			const t = tickets.create(
				{
					title: "編號前綴",
					repo,
					story: "身為擁有者，我想要編號有前綴。",
					acceptance: ["Given 開工，When 讀 brief，Then 編號是 FOX-N"],
					weight: "light",
					dependsOn: [dep],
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
			const sid = (ack.result as { sessionId: string }).sessionId;
			await idle(sid);
			const system = await lastSystemPrompt(sid);
			assert.match(system, new RegExp(`Quick Brown Fox ticket FOX-${t.id}\\b`));
			noHashIds(system, "system prompt");
			// The lead's rules describe the new squash.
			const owns = system
				.split("\n")
				.find((l) => l.startsWith("- You own this ticket"));
			assert.ok(owns);
			assert.doesNotMatch(owns, /only the title and trailers/);
			assert.match(owns, new RegExp(`"FOX-${t.id}: <title>"`));
			assert.match(
				owns,
				/every commit message of this branch \(subject and body, oldest first, no merge commits\)/,
			);
			const brief = (await usersOf(sid))[0];
			assert.match(
				brief,
				new RegExp(`^Work on Quick Brown Fox ticket FOX-${t.id}: 編號前綴`),
			);
			assert.match(brief, new RegExp(`^- FOX-${dep} 前一步: `, "m"));
			noHashIds(brief, "first brief");

			const wt = (
				await ctx.device.request<{ sessions: SessionInfo[] }, "session.list">(
					"session.list",
					{},
				)
			).sessions.find((x) => x.sessionId === sid)?.worktree;
			assert.ok(wt);
			const wtPath = execFileSync(
				"git",
				["-C", repo, "worktree", "list", "--porcelain"],
				{ encoding: "utf8" },
			)
				.split("\n\n")
				.find((b) => b.includes(`branch refs/heads/${wt.branch}`))
				?.split("\n")[0]
				.slice("worktree ".length) as string;
			await commit(wtPath, "fox.txt", "x");
			const token = (
				(
					await ctx.device.request<SessionHistory, "session.history">(
						"session.history",
						{ sessionId: sid, fromSeq: 0 },
					)
				).events[0].event as { foxEnv: Record<string, string> }
			).foxEnv.FOX_SESSION_TOKEN;
			await ticketCall(sock(), token, "status", { status: "review" });
			await sendBack(t.id, sid);
			const back = await backBrief(sid, 1);
			assert.match(
				back,
				new RegExp(
					`^Quick Brown Fox ticket FOX-${t.id} \\(編號前綴\\) is back`,
				),
			);
			noHashIds(back, "come-back brief");
			await idle(sid);
			noHashIds(await lastSystemPrompt(sid), "resumed system prompt");
			tickets.setStatusByUser(t.id, "cancelled");
			await ctx.device.command("session.close", { sessionId: sid });
		});
	});
}
