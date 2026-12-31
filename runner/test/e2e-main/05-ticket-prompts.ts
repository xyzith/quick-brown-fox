/**
 * What a ticket session is told: cost and report language. A module of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { SessionHistory, SessionInfo } from "@fox/shared";
import { controlSocket } from "../../src/paths.ts";
import { Runner } from "../../src/runner.ts";
import { ticketCall } from "../../src/worker-cli.ts";
import { jwt } from "../fixtures/access.ts";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { ticketPromptOf } from "../fixtures/phase-docs.ts";
import { detailSub, openTicket } from "../fixtures/tickets-ui.ts";
import { homeIn, waitFor } from "../fixtures/util.ts";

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
				home: homeIn(ctx.tmp),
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
}
