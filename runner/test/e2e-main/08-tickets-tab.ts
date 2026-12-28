/**
 * The web 工單 tab in Chromium, against the shared hub and runner. A module of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { SessionHistory, SessionInfo } from "@fox/shared";
import type { Locator, Page } from "playwright";
import { ownerHeaders } from "../fixtures/access.ts";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { msSelected, msToggle } from "../fixtures/multi-select.ts";
import {
	button,
	detailSub,
	openTicket,
	reloadTickets,
	shownIds,
	ticketDetail,
	ticketForm,
	ticketHead,
	ticketList,
	ticketNew,
} from "../fixtures/tickets-ui.ts";
import { gitRepo, runnerCli, sleep, waitFor } from "../fixtures/util.ts";

export function register(ctx: MainCtx) {
	const {
		NOVA_NAME,
		OTHER,
		OTHER_NAME,
		REPOS,
		listed,
		quietNova,
		testRepos,
		tickets,
		ticketsPage,
	} = ctx;
	describe("web 工單 tab in Chromium (<fox-tickets>, against this hub and runner)", () => {
		before(quietNova);
		let repo: string;
		let manualId: number;
		/** The planner the page started, and the draft it made. */
		const planned: { sessionId?: string; ticket?: number } = {};
		const page = async () => (await ticketsPage()).page;
		const listSessions = async () =>
			(
				await ctx.device.request<{ sessions: SessionInfo[] }, "session.list">(
					"session.list",
					{},
				)
			).sessions;
		/** ＋ 新工單 on a freshly loaded page (the box starts from what is remembered). */
		const newBox = async (p: Page) => {
			await p.reload();
			await reloadTickets(p);
			await button(ticketList(p), "+ New ticket").click();
			await ticketNew(p).getByLabel("What do you want to build?").waitFor();
		};
		/** The 對話 tab shows session `sid` (what openSession did on the shim). */
		const chatShows = (p: Page, sid: string) =>
			p
				.locator(
					`fox-app main > fox-chat button.session.active[data-session="${sid}"]`,
				)
				.waitFor();
		/** Option texts and values of a select. */
		const options = (sel: Locator) =>
			sel
				.locator("option")
				.evaluateAll((os) =>
					os.map((o) => [o.textContent, (o as HTMLOptionElement).value]),
				);
		const LISTED = REPOS.map((r) => [r.name, r.name]);

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = listed(gitRepo(join(ctx.tmp, "web-repo")));
		});
		after(async () => {
			if (planned.sessionId)
				await ctx.device.command("session.close", {
					sessionId: planned.sessionId,
				});
		});

		test("＋ 新工單 shows only 想做什麼？, a repo select of the list's names and a submit button [FOX-7 AC1]", async () => {
			const p = await page();
			await newBox(p);
			const box = ticketNew(p);
			assert.deepEqual(
				await box
					.locator("label")
					.evaluateAll((ls) => ls.map((l) => l.firstChild?.textContent)),
				["What do you want to build?", "Repo"],
			);
			assert.equal(
				await box
					.getByLabel("What do you want to build?")
					.evaluate((e) => e.tagName),
				"TEXTAREA",
			);
			const sel = box.getByLabel("Repo");
			assert.equal(await sel.evaluate((e) => e.tagName), "SELECT");
			assert.deepEqual(LISTED, [
				["fox", NOVA_NAME],
				["other-repo", OTHER_NAME],
			]);
			// The hub's list: the named repos first, then this file's temp repos.
			const shown = await options(sel);
			assert.deepEqual(shown.slice(0, LISTED.length), LISTED);
			for (const [, name] of shown)
				assert.ok(
					testRepos.some((r) => r.name === name),
					name,
				);
			// Nothing chosen yet: the first entry.
			assert.equal(await sel.inputValue(), NOVA_NAME);
			// FOX-95: the image picker's file input is no path box.
			assert.equal(
				await box.locator("input:not([type=file])").count(),
				0,
				"no path text box",
			);
			assert.equal(await button(box, "Start planning").count(), 1);
			for (const gone of ["Title", "Story", "Acceptance criteria", "Weight"])
				assert.equal(await box.getByLabel(gone).count(), 0, gone);
		});

		test("an empty box creates no session", async () => {
			const p = await page();
			await newBox(p);
			const before = (await listSessions()).length;
			const text = ticketNew(p).getByLabel("What do you want to build?");
			await text.fill("   ");
			await button(ticketNew(p), "Start planning").click();
			await sleep(200);
			assert.equal((await listSessions()).length, before);
			assert.equal(
				await text.evaluate((e) => document.activeElement === e),
				true,
			);
			assert.equal(await ticketNew(p).count(), 1, "still on the box");
		});

		test("choosing other-repo and submitting starts a planner on its NOVA path with the text, then opens it [FOX-7 AC1]", async () => {
			const p = await page();
			await newBox(p);
			const had = new Set((await listSessions()).map((s) => s.sessionId));
			await ticketNew(p)
				.getByLabel("What do you want to build?")
				.fill("我想要深色模式");
			await ticketNew(p).getByLabel("Repo").selectOption(OTHER_NAME);
			await button(ticketNew(p), "Start planning").click();
			const s = await waitFor(
				async () => (await listSessions()).find((x) => !had.has(x.sessionId)),
				"the planner session",
			);
			planned.sessionId = s.sessionId;
			assert.equal(s.planner, true);
			const init = await sessionInit(ctx.device, s.sessionId);
			assert.equal(init.argv[init.argv.indexOf("--add-dir") + 1], OTHER);
			await chatShows(p, s.sessionId);
			// The fake claude echoes its first user message.
			let events: { event: unknown }[] = [];
			for (const end = Date.now() + 5000; Date.now() < end; ) {
				events = (
					await ctx.device.request<SessionHistory, "session.history">(
						"session.history",
						{ sessionId: s.sessionId, fromSeq: 0 },
					)
				).events;
				if (
					events.some((e) => (e.event as { type?: string }).type === "result")
				)
					break;
				await sleep(20);
			}
			const result = events.find(
				(e) => (e.event as { type?: string }).type === "result",
			)?.event as { result: string };
			assert.equal(result.result, "echo: 我想要深色模式");
		});

		test("the last repo chosen anywhere is the default of ＋ 新工單 next time [FOX-7 AC2]", async () => {
			const p = await page();
			const repoOf = () => ticketNew(p).getByLabel("Repo");
			// Chosen in ＋ 新工單 by the test above.
			await newBox(p);
			assert.equal(await repoOf().inputValue(), OTHER_NAME);
			// Chosen in 新對話 (its 工作目錄 is the same select).
			await p
				.locator("nav.tabs")
				.getByRole("button", { name: "Chat", exact: true })
				.click();
			const chat = p.locator("fox-app main > fox-chat");
			await button(chat, "+ New chat").click();
			const cwd = chat.locator("section.pane.new").getByLabel("Directory");
			assert.equal(await cwd.inputValue(), OTHER_NAME);
			await cwd.selectOption(NOVA_NAME);
			await newBox(p);
			assert.equal(await repoOf().inputValue(), NOVA_NAME);
			await repoOf().selectOption(OTHER_NAME);
			await newBox(p);
			assert.equal(await repoOf().inputValue(), OTHER_NAME);
			// A remembered path no longer on the list: the first entry.
			await p.evaluate(() => localStorage.setItem("fox.cwd", "/srv/gone"));
			await newBox(p);
			assert.equal(await repoOf().inputValue(), NOVA_NAME);
			await p.evaluate((f) => localStorage.setItem("fox.cwd", f), OTHER_NAME);
		});

		test("a planner's draft has 繼續討論, which opens that planner session", async () => {
			const p = await page();
			const sid = planned.sessionId as string;
			assert.ok(sid, "needs the planner from the test before");
			const h = await ctx.device.request<SessionHistory, "session.history">(
				"session.history",
				{ sessionId: sid, fromSeq: 0 },
			);
			const env = (h.events[0].event as { foxEnv: Record<string, string> })
				.foxEnv;
			const r = await runnerCli(env, [
				"ticket",
				"draft",
				"create",
				"--title",
				"深色模式",
				// A temp repo: approving it below must not start work in a real one.
				"--repo",
				repo,
				"--story",
				"身為 owner，我想要深色模式。",
				"--criterion",
				"Given 深色系統，When 打開 /admin，Then 頁面是深色",
			]);
			assert.equal(r.code, 0, r.stderr);
			const id = (JSON.parse(r.stdout) as { id: number }).id;
			planned.ticket = id;
			await openTicket(p, id);
			const b = button(ticketDetail(p), "Continue planning");
			assert.equal(await b.count(), 1);
			await b.click();
			await chatShows(p, sid);
			const s = (await listSessions()).find((x) => x.sessionId === sid);
			assert.equal(s?.planner, true);
		});

		const api = async (method: string, path: string, body: unknown) =>
			fetch(`${ctx.base.replace(/^ws:/, "http:")}/admin/api/tickets${path}`, {
				method,
				headers: {
					...(await ownerHeaders()),
					"X-Fox": "1",
					"Content-Type": "application/json",
				},
				body: JSON.stringify(body),
			});
		const manual = {
			title: "Manual",
			repo: NOVA_NAME,
			story: "by hand",
			acceptance: ["Given x, When y, Then z"],
			weight: "light",
		};

		test("a draft made through the API has no 繼續討論", async () => {
			const p = await page();
			const res = await api("POST", "", manual);
			assert.equal(res.status, 201, await res.clone().text());
			manualId = ((await res.json()) as { ticket: { id: number } }).ticket.id;
			await openTicket(p, manualId);
			assert.equal(await button(ticketDetail(p), "Edit").count(), 1);
			assert.equal(
				await button(ticketDetail(p), "Continue planning").count(),
				0,
			);
		});

		test("/admin/api/tickets refuses a repo off the list on create and on a draft's repo change; listed ones pass [FOX-7 AC3]", async () => {
			const before = tickets.list().length;
			const off = await api("POST", "", { ...manual, repo: "/srv/other" });
			assert.equal(off.status, 400);
			const err = ((await off.json()) as { error: string }).error;
			assert.match(err, /repo \/srv\/other is not on the repo list/);
			assert.match(err, /\(fox, other-repo/);
			assert.equal(tickets.list().length, before);
			const ok = await api("POST", "", { ...manual, repo: OTHER_NAME });
			assert.equal(ok.status, 201, await ok.clone().text());
			const id = ((await ok.json()) as { ticket: { id: number } }).ticket.id;
			const moved = await api("PUT", `/${id}`, {
				...manual,
				repo: "/srv/other",
			});
			assert.equal(moved.status, 400);
			assert.match(
				((await moved.json()) as { error: string }).error,
				/not on the repo list/,
			);
			assert.equal(tickets.get(id)?.repo, OTHER_NAME);
			const back = await api("PUT", `/${id}`, manual);
			assert.equal(back.status, 200, await back.clone().text());
			assert.equal(tickets.get(id)?.repo, NOVA_NAME);
			tickets.setStatusByUser(id, "cancelled");
		});

		test("編輯 on a draft: repo is a select of the list's names; choosing other-repo saves its NOVA path [FOX-7 AC1]", async () => {
			const p = await page();
			await openTicket(p, manualId);
			await button(ticketDetail(p), "Edit").click();
			const f = ticketForm(p);
			await button(f, "Save").waitFor();
			assert.equal(await f.getByLabel("Title").inputValue(), "Manual");
			const sel = f.getByLabel("Repo");
			assert.equal(await sel.evaluate((e) => e.tagName), "SELECT");
			assert.deepEqual((await options(sel)).slice(0, LISTED.length), LISTED);
			assert.equal(await sel.inputValue(), NOVA_NAME);
			// The only text inputs are the title and the prerequisites (none);
			// the image picker's file input (FOX-97) is not one.
			assert.deepEqual(
				await f
					.locator("input:not([type=file])")
					.evaluateAll((is) => is.map((i) => (i as HTMLInputElement).value)),
				["Manual", ""],
			);
			await sel.selectOption(OTHER_NAME);
			await f.getByLabel("Title").fill("Manual v2");
			await f.getByLabel("Story").fill("edited by hand");
			await f
				.getByLabel("Acceptance criteria")
				.fill("Given a, When b, Then c\nGiven d, When e, Then f");
			await button(f, "Save").click();
			await ticketHead(p, manualId)
				.filter({ hasText: new RegExp(`^FOX-${manualId} Manual v2$`) })
				.waitFor();
			const t = tickets.get(manualId);
			assert.equal(t?.title, "Manual v2");
			assert.equal(t?.story, "edited by hand");
			assert.equal(t?.weight, "light");
			assert.equal(t?.repo, OTHER_NAME);
			assert.deepEqual(
				t?.acceptance.map((c) => c.text),
				["Given a, When b, Then c", "Given d, When e, Then f"],
			);
		});

		test("an approved planner ticket has no 繼續討論", async () => {
			const p = await page();
			const id = planned.ticket as number;
			assert.ok(id, "needs the planner's draft");
			await openTicket(p, id);
			assert.equal(
				await button(ticketDetail(p), "Continue planning").count(),
				1,
			);
			await button(ticketDetail(p), "Approve").click();
			await waitFor(() => tickets.get(id)?.status === "ready", "approved");
			await detailSub(p)
				.filter({ hasText: /^\S+ Approved/ })
				.waitFor();
			assert.equal(
				await button(ticketDetail(p), "Continue planning").count(),
				0,
			);
			assert.equal(await button(ticketDetail(p), "Edit").count(), 0);
		});

		describe("工單篩選 (each test on a fresh filter in localStorage)", () => {
			const FOX = NOVA_NAME;
			/** Ticket ids of this describe, by what they are. */
			const ids = {} as Record<
				"draftFox" | "reviewFox" | "reviewOther" | "done" | "cancelled",
				number
			>;
			const make = (title: string, repo: string) =>
				tickets.create({ ...manual, title, repo }, "user").id;
			/** Straight to review, as a session would hand it in (no ready, so the scheduler never sees it). */
			const toReview = (id: number) =>
				tickets.sessionOp(id, "filter-test", "status", { status: "review" });

			before(() => {
				ids.draftFox = make("篩選 草稿 fox", FOX);
				ids.reviewFox = make("篩選 待驗收 fox", FOX);
				toReview(ids.reviewFox);
				ids.reviewOther = make("篩選 待驗收 other-repo", OTHER_NAME);
				toReview(ids.reviewOther);
				ids.done = make("篩選 完成", FOX);
				toReview(ids.done);
				tickets.setStatusByUser(ids.done, "done");
				ids.cancelled = make("篩選 取消", FOX);
				tickets.setStatusByUser(ids.cancelled, "cancelled");
			});
			after(async () => {
				for (const id of [ids.draftFox, ids.reviewFox, ids.reviewOther])
					tickets.setStatusByUser(id, "cancelled");
				// The page's list holds the filter it loaded: reload it too.
				const p = await page();
				await p.evaluate(() => localStorage.removeItem("fox.ticketFilter"));
				await p.reload();
				await p.locator("nav.tabs").waitFor({ state: "visible" });
			});

			/** The page with no saved filter, as a new browser would have it. */
			const fresh = async () => {
				const p = await page();
				await p.evaluate(() => localStorage.removeItem("fox.ticketFilter"));
				await p.reload();
				await reloadTickets(p);
				return p;
			};
			/** The status selector (<fox-multi-select>, FOX-52). */
			const statuses = (p: Page) => ticketList(p).locator("fox-multi-select");
			const checked = (p: Page) => msSelected(statuses(p));
			const repoSel = (p: Page) =>
				ticketList(p).getByRole("combobox", { name: "Repo" });
			const filteredNote = (p: Page) =>
				ticketList(p)
					.locator("p")
					.evaluateAll((ps) =>
						ps
							.map((x) => x.textContent ?? "")
							.filter((t) => t.includes("filtered out")),
					);
			/**
			 * Reload until the list is what `want` says of the hub's tickets
			 * now (other describes' tickets may still be moving).
			 */
			const loadUntil = async (
				p: Page,
				want: (t: ReturnType<typeof tickets.list>[number]) => boolean,
			) => {
				let exp: number[] = [];
				let got: number[] = [];
				let all = 0;
				for (const end = Date.now() + 5000; ; ) {
					await reloadTickets(p);
					await sleep(100);
					const list = tickets.list();
					all = list.length;
					exp = list
						.filter(want)
						.map((t) => t.id)
						.sort((a, b) => a - b);
					got = [...(await shownIds(p))].sort((a, b) => a - b);
					if (JSON.stringify(got) === JSON.stringify(exp) || Date.now() > end)
						break;
					await sleep(50);
				}
				assert.deepEqual(got, exp);
				return { shown: exp, hidden: all - exp.length };
			};
			const open = (t: { status: string }) =>
				t.status !== "done" && t.status !== "cancelled";

			test("工單篩選：預設藏 done 與 cancelled，顯示另有 N 張被篩掉 [FOX-17 AC1]", async () => {
				const p = await fresh();
				const { shown, hidden } = await loadUntil(p, open);
				for (const id of [ids.draftFox, ids.reviewFox, ids.reviewOther])
					assert.ok(shown.includes(id), `#${id} shown`);
				for (const id of [ids.done, ids.cancelled])
					assert.ok(!shown.includes(id), `#${id} hidden`);
				assert.ok(hidden >= 2);
				assert.deepEqual(await filteredNote(p), [
					`${hidden} more filtered out`,
				]);
				assert.deepEqual(await checked(p), [
					"Draft",
					"Approved",
					"Running",
					"Blocked",
					"In review",
					"Manual steps",
				]);
				assert.equal(await repoSel(p).inputValue(), "");
			});

			test("工單篩選：只勾 review，清單只剩 review 的工單 [FOX-17 AC2]", async () => {
				const p = await fresh();
				await msToggle(
					statuses(p),
					"Draft",
					"Approved",
					"Running",
					"Blocked",
					"Manual steps",
				);
				assert.deepEqual(await checked(p), ["In review"]);
				const { shown, hidden } = await loadUntil(
					p,
					(t) => t.status === "review",
				);
				assert.ok(
					shown.includes(ids.reviewFox) && shown.includes(ids.reviewOther),
				);
				for (const id of shown)
					assert.equal(tickets.get(id)?.status, "review", `#${id}`);
				assert.deepEqual(await filteredNote(p), [
					`${hidden} more filtered out`,
				]);
			});

			test("工單篩選：選 repo＝fox，清單只剩 fox 的工單 [FOX-17 AC3]", async () => {
				const p = await fresh();
				const sel = repoSel(p);
				assert.equal(await sel.evaluate((e) => e.tagName), "SELECT");
				assert.deepEqual((await options(sel)).slice(0, 3), [
					["All repos", ""],
					...LISTED,
				]);
				await sel.selectOption(FOX);
				assert.equal(await repoSel(p).inputValue(), FOX);
				const { shown } = await loadUntil(p, (t) => open(t) && t.repo === FOX);
				assert.ok(
					shown.includes(ids.draftFox) && shown.includes(ids.reviewFox),
				);
				assert.ok(!shown.includes(ids.reviewOther));
				for (const id of shown) assert.equal(tickets.get(id)?.repo, FOX);
			});

			test("篩選存在 localStorage，重新整理後還在 [FOX-17 AC4]", async () => {
				const p = await fresh();
				await msToggle(
					statuses(p),
					"Draft",
					"Approved",
					"Running",
					"Blocked",
					"Manual steps",
				);
				await msToggle(statuses(p), "Done");
				await repoSel(p).selectOption(FOX);
				const want = (t: { status: string; repo: string }) =>
					(t.status === "review" || t.status === "done") && t.repo === FOX;
				const before = await loadUntil(p, want);
				assert.ok(
					await p.evaluate(() => localStorage.getItem("fox.ticketFilter")),
				);
				// 重新整理: the real thing.
				await p.reload();
				await reloadTickets(p);
				assert.deepEqual(await checked(p), ["In review", "Done"]);
				assert.equal(await repoSel(p).inputValue(), FOX);
				const after = await loadUntil(p, want);
				assert.deepEqual(after, before);
				assert.ok(after.shown.includes(ids.reviewFox));
				assert.ok(after.shown.includes(ids.done));
				for (const id of [ids.draftFox, ids.reviewOther, ids.cancelled])
					assert.ok(!after.shown.includes(id), `#${id} filtered`);
			});
		});
	});
}
