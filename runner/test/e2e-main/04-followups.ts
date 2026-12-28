/**
 * Ticket followups: recorded by the session (#31), shown and turned into drafts (#32). A module of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { type SessionInfo, specHash, type Ticket } from "@fox/shared";
import type { Page } from "playwright";
import { ownerHeaders } from "../fixtures/access.ts";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { ticketPromptOf } from "../fixtures/phase-docs.ts";
import { button, openTicket, ticketDetail } from "../fixtures/tickets-ui.ts";
import { gitRepo, runnerCli, waitFor } from "../fixtures/util.ts";

export function register(ctx: MainCtx) {
	const {
		NO_SESSION,
		approve,
		firstUserOf,
		listed,
		quietNova,
		startPlanner,
		tamper,
		tickets,
		ticketsPage,
	} = ctx;
	describe("ticket followups: out-of-scope findings recorded on the ticket (#31)", () => {
		before(quietNova);
		let repo: string;
		const opened: string[] = [];
		const initOf = (sessionId: string) => sessionInit(ctx.device, sessionId);
		/** A started ticket: id, its session and the first claude's init. */
		let started: {
			id: number;
			sessionId: string;
			init: { foxEnv: Record<string, string>; argv: string[] };
		};

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = gitRepo(listed(join(ctx.tmp, "followup-repo")));
			const t = tickets.create(
				{
					title: "followups",
					repo,
					story: "身為擁有者，我希望漏掉的事不會消失。",
					acceptance: ["Given 開工，When 發現既存問題，Then 記成後續事項"],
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
			started = { id: t.id, sessionId, init: await initOf(sessionId) };
		});
		after(async () => {
			for (const sessionId of opened)
				await ctx.device.command("session.close", { sessionId });
		});

		test("a ticket session's ticket followup is stored on its ticket with kind and session, and browsers are told [FOX-31 AC1]", async () => {
			const { id, sessionId, init } = started;
			const specBefore = tickets.get(id) as Ticket;
			const changed: number[] = [];
			const off = ctx.device.onTicket((t) => changed.push(t));
			const followup = (
				title: string,
				note: string,
				more: string[] = [],
				input?: string,
			) =>
				runnerCli(
					init.foxEnv,
					["ticket", "followup", "--title", title, "--note", note, ...more],
					input,
				);
			try {
				const r = await followup(
					"舊的 flaky 測試",
					"e2e #4 AC5 偶爾逾時，與本單無關",
					["--kind", "existing"],
				);
				assert.equal(r.code, 0, r.stderr);
				await waitFor(() => changed.includes(id), "tickets hint");
				const r2 = await followup(
					"沒做完",
					"-",
					["--kind", "unfinished"],
					"README 還沒寫",
				);
				assert.equal(r2.code, 0, r2.stderr);
				// Without --kind it is an existing problem (decision D1).
				const r3 = await followup("預設種類", "n");
				assert.equal(r3.code, 0, r3.stderr);
				const bad = await followup("x", "n", ["--kind", "other"]);
				assert.notEqual(bad.code, 0);
				assert.match(bad.stderr, /--kind existing\|unfinished/);
			} finally {
				off();
			}
			const t = tickets.get(id) as Ticket;
			const fs = t.followups;
			assert.equal(fs.length, 3);
			assert.deepEqual(
				fs.map(({ createdAt: _, ...f }) => f),
				[
					{
						id: "F1",
						title: "舊的 flaky 測試",
						note: "e2e #4 AC5 偶爾逾時，與本單無關",
						kind: "existing",
						by: sessionId,
					},
					{
						id: "F2",
						title: "沒做完",
						note: "README 還沒寫",
						kind: "unfinished",
						by: sessionId,
					},
					{
						id: "F3",
						title: "預設種類",
						note: "n",
						kind: "existing",
						by: sessionId,
					},
				],
			);
			for (const f of fs)
				assert.ok(!Number.isNaN(Date.parse(f.createdAt)), f.createdAt);
			assert.ok(
				tickets
					.events(id)
					.some(
						(e) =>
							e.kind === "followup" &&
							e.by === `session:${sessionId}` &&
							e.text.includes("舊的 flaky 測試"),
					),
			);
			// Not spec: the stored start grant stays good, status unchanged.
			assert.equal(t.status, specBefore.status);
			assert.equal(await specHash(t), await specHash(specBefore));
			// ticket show and /admin/api/tickets carry them.
			const show = await runnerCli(init.foxEnv, ["ticket", "show"]);
			assert.equal(show.code, 0, show.stderr);
			assert.equal((JSON.parse(show.stdout) as Ticket).followups.length, 3);
			const api = await fetch(
				`${ctx.base.replace(/^ws:/, "http:")}/admin/api/tickets/${id}`,
				{
					headers: await ownerHeaders(),
				},
			);
			assert.equal(api.status, 200);
			const body = (await api.json()) as { ticket: Ticket };
			assert.equal(body.ticket.followups[1]?.kind, "unfinished");
		});

		test("a session not on a ticket, a planner, and a call without a token are refused ticket followup [FOX-31 AC2]", async () => {
			const args = ["ticket", "followup", "--title", "t", "--note", "n"];
			const before = (tickets.get(started.id) as Ticket).followups.length;
			// A manager session with no ticket has a token but no ticket.
			const m = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "x",
				manager: true,
			});
			assert.equal(m.ok, true, m.error ?? "");
			const mid = (m.result as { sessionId: string }).sessionId;
			opened.push(mid);
			const mgr = await initOf(mid);
			const r1 = await runnerCli(mgr.foxEnv, args);
			assert.notEqual(r1.code, 0);
			assert.match(r1.stderr, /not working on a ticket/);
			const planner = await startPlanner(repo);
			opened.push(planner.sessionId);
			const r2 = await runnerCli(planner.env, args);
			assert.notEqual(r2.code, 0);
			assert.match(
				r2.stderr,
				/planner session may only create and update ticket drafts/,
			);
			// A plain session gets no FOX_SESSION_TOKEN at all.
			const { FOX_SESSION_TOKEN: _, ...noToken } = started.init.foxEnv;
			const r3 = await runnerCli({ ...noToken, FOX_SESSION_TOKEN: "" }, args);
			assert.notEqual(r3.code, 0);
			assert.match(r3.stderr, /no valid FOX_SESSION_TOKEN/);
			// Nothing was stored.
			assert.equal(
				(tickets.get(started.id) as Ticket).followups.length,
				before,
			);
		});

		test("a started ticket's system prompt says out-of-scope existing problems and unfinished parts go to ticket followup, not into this ticket's scope [FOX-31 AC3]", async () => {
			const prompt = ticketPromptOf(started.init.argv);
			assert.match(
				prompt,
				/"\$FOX_RUNNER_BIN" ticket followup --title T --note N \[--kind existing\|unfinished\]/,
			);
			assert.match(
				prompt,
				/Stay inside the ticket's scope: a problem you find that was already there \(kind existing\) or a part you did not finish \(kind unfinished\), when it is outside this ticket's criteria, goes to ticket followup; do not fix or build it here and do not widen the scope yourself/,
			);
			assert.match(
				prompt,
				/A review finding you do not change because it is outside this ticket's scope is recorded with ticket followup too/,
			);
		});
	});

	describe("ticket followups in the detail, 轉成草稿 (#32)", () => {
		before(quietNova);
		let repo: string;
		let origin: number;
		const BRANCH = "fox/f0110032";
		const opened: string[] = [];
		const page = async () => (await ticketsPage()).page;
		const item = (p: Page, fid: string) =>
			ticketDetail(p).locator(`.followup[data-followup="${fid}"]`);
		const followup = (fid: string) =>
			(tickets.get(origin) as Ticket).followups.find((f) => f.id === fid);
		/** Clicks 轉成草稿 on `fid`; resolves with the planner the page switched to. */
		async function convert(p: Page, fid: string) {
			await openTicket(p, origin);
			await button(item(p, fid), "Make draft").click();
			await p.waitForURL(/#\/chat\/[0-9a-f-]{36}$/);
			const sid = new URL(p.url()).hash.slice("#/chat/".length);
			opened.push(sid);
			return sid;
		}
		/** The planner's init event (its FOX_ env). */
		const initOf = (sessionId: string) => sessionInit(ctx.device, sessionId);
		/** session.close, retried while the planner's turn still runs. */
		const close = (sessionId: string) =>
			waitFor(
				async () =>
					(await ctx.device.command("session.close", { sessionId })).ok,
				`close ${sessionId}`,
				15_000,
			);

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = gitRepo(listed(join(ctx.tmp, "followup-ui-repo")));
			origin = tickets.create(
				{
					title: "原本的工單",
					repo,
					story: "s",
					acceptance: ["Given a，When b，Then c"],
				},
				"user",
			).id;
			tamper(origin, (t) => {
				t.status = "review";
				t.delivery = { branch: BRANCH, head: "a".repeat(40), at: t.createdAt };
				t.followups = [
					{
						id: "F1",
						title: "舊的 flaky 測試",
						note: "e2e #4 AC5 偶爾逾時",
						kind: "existing",
						by: NO_SESSION,
						createdAt: t.createdAt,
					},
					{
						id: "F2",
						title: "README 沒寫",
						note: "安裝步驟還沒補",
						kind: "unfinished",
						by: NO_SESSION,
						createdAt: t.createdAt,
					},
				];
			});
		});
		after(async () => {
			for (const sessionId of opened)
				await ctx.device.command("session.close", { sessionId });
		});

		test("the detail lists each followup with title, note, kind and 轉成草稿 [FOX-32 AC1]", async () => {
			const p = await page();
			await openTicket(p, origin);
			await ticketDetail(p)
				.getByRole("heading", { name: "Follow-ups" })
				.waitFor();
			const f1 = item(p, "F1");
			await f1.filter({ hasText: "舊的 flaky 測試" }).waitFor();
			const t1 = (await f1.textContent()) ?? "";
			assert.match(t1, /e2e #4 AC5 偶爾逾時/);
			assert.match(t1, /Pre-existing/);
			assert.equal(await button(f1, "Make draft").count(), 1);
			const t2 = (await item(p, "F2").textContent()) ?? "";
			assert.match(t2, /README 沒寫/);
			assert.match(t2, /安裝步驟還沒補/);
			assert.match(t2, /Unfinished/);
			assert.equal(await button(item(p, "F2"), "Make draft").count(), 1);
		});

		test("轉成草稿 starts a planner with the followup and the origin ticket's title and branch; the item shows 規劃中 linking to it [FOX-32 AC2]", async () => {
			const p = await page();
			const sid = await convert(p, "F1");
			// Recorded by the time the page switched to 對話.
			assert.equal(followup("F1")?.planning, sid);
			const s = (
				await ctx.device.request<{ sessions: SessionInfo[] }, "session.list">(
					"session.list",
					{},
				)
			).sessions.find((x) => x.sessionId === sid);
			assert.equal(s?.planner, true);
			assert.equal(s?.cwd, join(ctx.paths.stateDir, "planners", sid));
			const first = await firstUserOf(sid);
			for (const want of [
				"舊的 flaky 測試",
				"e2e #4 AC5 偶爾逾時",
				"existing problem",
				`FOX-${origin}`,
				"原本的工單",
				BRANCH,
				"a".repeat(40),
			])
				assert.ok(first.includes(want), `${want} in ${first}`);
			// Not the 前提 wording the planner turns into dependsOn.
			assert.doesNotMatch(first, /(前提|prerequisite) (#|FOX-)\d/i);
			await openTicket(p, origin);
			const link = item(p, "F1").getByRole("link", {
				name: "Planning (open the chat)",
			});
			await link.waitFor();
			assert.equal(await link.getAttribute("href"), `#/chat/${sid}`);
			assert.equal(await button(item(p, "F1"), "Make draft").count(), 0);
		});

		test("the planner's first ticket draft create marks the followup converted to that draft, which has no prerequisite [FOX-32 AC3]", async () => {
			const p = await page();
			await openTicket(p, origin);
			const sid = followup("F1")?.planning as string;
			assert.ok(sid);
			const init = await initOf(sid);
			const draft = async (title: string) => {
				const r = await runnerCli(
					init.foxEnv,
					["ticket", "draft", "create", "-"],
					JSON.stringify({
						title,
						story: "s",
						acceptance: ["Given x，When y，Then z"],
						weight: "light",
					}),
				);
				assert.equal(r.code, 0, r.stderr);
				return (JSON.parse(r.stdout) as Ticket).id;
			};
			const m = await draft("修 flaky 測試");
			assert.equal(followup("F1")?.convertedTo, m);
			assert.equal(followup("F1")?.planning, undefined);
			assert.deepEqual((tickets.get(m) as Ticket).dependsOn, []);
			// The hub pushed it: no reload.
			const link = item(p, "F1").getByRole("link", { name: `Became FOX-${m}` });
			await link.waitFor();
			assert.equal(await link.getAttribute("href"), `#/tickets/FOX-${m}`);
			assert.equal(await button(item(p, "F1"), "Make draft").count(), 0);
			// Only the first draft counts.
			await draft("另一張");
			assert.equal(followup("F1")?.convertedTo, m);
			await close(sid);
			assert.equal(followup("F1")?.convertedTo, m);
		});

		test("closing a planner that made no draft puts its followup back to 轉成草稿 [FOX-32 AC4]", async () => {
			const p = await page();
			const sid = await convert(p, "F2");
			assert.equal(followup("F2")?.planning, sid);
			await openTicket(p, origin);
			await item(p, "F2")
				.getByRole("link", { name: "Planning (open the chat)" })
				.waitFor();
			await close(sid);
			await waitFor(
				() => followup("F2")?.planClosed === true,
				"F2's planner closed",
			);
			assert.equal(followup("F2")?.convertedTo, undefined);
			// Pushed: the open detail shows the button again.
			await button(item(p, "F2"), "Make draft").waitFor();
			assert.equal(
				await item(p, "F2")
					.getByRole("link", { name: "Planning (open the chat)" })
					.count(),
				0,
			);
		});

		test("session.close interrupt, sent right after create, interrupts and closes the planner and frees its followup (#32)", async () => {
			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "plan",
				planner: true,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const sid = (ack.result as { sessionId: string }).sessionId;
			opened.push(sid);
			tamper(origin, (t) => {
				t.followups.push({
					id: "F3",
					title: "t",
					note: "n",
					kind: "existing",
					by: NO_SESSION,
					createdAt: t.createdAt,
					planning: sid,
				});
			});
			const c = await ctx.device.command("session.close", {
				sessionId: sid,
				interrupt: true,
			});
			assert.equal(c.ok, true, c.error ?? "");
			await waitFor(
				() => followup("F3")?.planClosed === true,
				"F3's planner interrupted and closed",
				15_000,
			);
		});
	});
}
