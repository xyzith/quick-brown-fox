/**
 * Manual steps (人工步驟, FOX-75): what a ticket session records for the
 * owner's hands outside the repo, checked off before or after 驗收. A module
 * of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { type SessionHistory, specHash, type Ticket } from "@fox/shared";
import { controlSocket } from "../../src/paths.ts";
import { workerCall } from "../../src/worker-cli.ts";
import { ownerHeaders } from "../fixtures/access.ts";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import {
	detailPending,
	listPending,
	manualAdd,
	manualApi,
	manualItem,
	manualItems,
	type StoredManualStep,
	seedStep,
	showAllStatuses,
	stepsOf,
} from "../fixtures/manual-steps.ts";
import { ticketPromptOf } from "../fixtures/phase-docs.ts";
import {
	button,
	openTicket,
	reloadTickets,
	ticketDetail,
	ticketRow,
} from "../fixtures/tickets-ui.ts";
import { gitRepo, runnerCli, waitFor } from "../fixtures/util.ts";

/** The TicketStore methods FOX-75 adds (called as the contract names them). */
interface ManualStore {
	addManualStep(
		id: number,
		step: { title: string; note: string; when: "before" | "after" },
		by: string,
	): unknown;
	setManualStepDone(
		id: number,
		mid: string,
		done: boolean,
		by: string,
	): unknown;
	deleteManualStep(id: number, mid: string, by: string): unknown;
}

export function register(ctx: MainCtx) {
	const { approve, listed, quietNova, tamper, tickets } = ctx;
	const steps = (id: number) => stepsOf(tickets.get(id));
	const initOf = (sessionId: string) => sessionInit(ctx.device, sessionId);
	/** Waits until session `id` has a result (its first turn ended). */
	const settled = (sessionId: string) =>
		waitFor(async () => {
			const h = await ctx.device.request<SessionHistory, "session.history">(
				"session.history",
				{ sessionId, fromSeq: 0 },
			);
			return h.events.some(
				(e) => (e.event as { type: string }).type === "result",
			);
		}, `first turn of ${sessionId}`);

	describe("manual steps recorded by the ticket session (FOX-75)", () => {
		before(quietNova);
		let repo: string;
		const opened: string[] = [];
		let started: {
			id: number;
			sessionId: string;
			init: { foxEnv: Record<string, string>; argv: string[] };
		};
		const manual = (env: Record<string, string>, more: string[]) =>
			runnerCli(env, ["ticket", "manual", ...more]);

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = gitRepo(listed(join(ctx.tmp, "manual-repo")));
			const t = tickets.create(
				{
					title: "Manual steps",
					repo,
					story: "身為擁有者，我希望 repo 外要我做的事記在工單上。",
					acceptance: ["Given 開工，When 需要人手，Then 記成人工步驟"],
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
			for (const sessionId of opened.reverse())
				await ctx.device.command("session.close", { sessionId });
		});

		test("a ticket session's ticket manual --when after stores M1 (after, not done) and the detail's 人工步驟 shows title, note and 驗收後 [FOX-75 AC1]", async () => {
			const { id, sessionId, init } = started;
			const before = tickets.get(id) as Ticket;
			const r = await manual(init.foxEnv, [
				"--title",
				"改 Rho 的 env",
				"--note",
				"在 Rho 的 env 加上 FOO=1",
				"--when",
				"after",
			]);
			assert.equal(r.code, 0, r.stderr);
			// Without --when it is a before step.
			const r2 = await manual(init.foxEnv, [
				"--title",
				"清掉舊資料",
				"--note",
				"刪掉 repo 外的暫存",
			]);
			assert.equal(r2.code, 0, r2.stderr);
			const got = steps(id);
			assert.deepEqual(
				got.map(({ createdAt: _, ...s }) => s),
				[
					{
						id: "M1",
						title: "改 Rho 的 env",
						note: "在 Rho 的 env 加上 FOO=1",
						when: "after",
						by: sessionId,
					},
					{
						id: "M2",
						title: "清掉舊資料",
						note: "刪掉 repo 外的暫存",
						when: "before",
						by: sessionId,
					},
				],
			);
			for (const s of got)
				assert.ok(!Number.isNaN(Date.parse(s.createdAt)), s.createdAt);
			assert.ok(
				tickets
					.events(id)
					.some((e) => e.kind === "manual" && e.by === `session:${sessionId}`),
				"a manual event by the session",
			);
			// Not spec: status and specHash unchanged.
			const now = tickets.get(id) as Ticket;
			assert.equal(now.status, before.status);
			assert.equal(await specHash(now), await specHash(before));
			// ticket show carries them.
			const show = await runnerCli(init.foxEnv, ["ticket", "show"]);
			assert.equal(show.code, 0, show.stderr);
			assert.equal(stepsOf(JSON.parse(show.stdout)).length, 2);

			const p = (await ctx.ticketsPage()).page;
			await openTicket(p, id);
			await ticketDetail(p)
				.getByRole("heading", { name: "Manual steps" })
				.waitFor();
			const m1 = manualItem(p, "M1");
			await m1.waitFor();
			const text = (await m1.textContent()) ?? "";
			assert.match(text, /M1 改 Rho 的 env/);
			assert.match(text, /在 Rho 的 env 加上 FOO=1/);
			assert.match(text, /After accept/);
			assert.match(text, /recorded by the session/);
			assert.equal(await m1.locator("input[type=checkbox]").isChecked(), false);
			assert.match(
				(await manualItem(p, "M2").textContent()) ?? "",
				/Before accept/,
			);
		});

		test("a manager or a worker on the ticket is refused ticket manual: only the ticket's own session records it; nothing is stored [FOX-75 AC2]", async () => {
			const args = ["--title", "t", "--note", "n"];
			const t2 = tickets.create(
				{
					title: "manager 的工單",
					repo,
					story: "s",
					acceptance: ["Given a，When b，Then c"],
				},
				"user",
			);
			const startedBefore = steps(started.id);
			// A plain manager: no ticket at all.
			const m = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "x",
				manager: true,
			});
			assert.equal(m.ok, true, m.error ?? "");
			const mid = (m.result as { sessionId: string }).sessionId;
			opened.push(mid);
			const mgr = await initOf(mid);
			const plain = await manual(mgr.foxEnv, args);
			assert.notEqual(plain.code, 0);
			assert.match(
				plain.stderr,
				/not working on a ticket|only the ticket's own session/,
			);
			// The manager bound to t2, as older ticket managers were (meta
			// names the ticket): its live token now speaks for t2.
			await settled(mid);
			const metaPath = join(ctx.paths.stateDir, "sessions", mid, "meta.json");
			await waitFor(async () => {
				const meta = JSON.parse(await readFile(metaPath, "utf8"));
				if (meta.ticket === t2.id) return true;
				await writeFile(
					`${metaPath}.tmp`,
					JSON.stringify({ ...meta, ticket: t2.id }),
				);
				await rename(`${metaPath}.tmp`, metaPath);
			}, "the manager's meta names the ticket");
			const r1 = await manual(mgr.foxEnv, args);
			assert.notEqual(r1.code, 0);
			assert.match(r1.stderr, /only the ticket's own session/);
			// Its worker, on the same ticket.
			const w = (await workerCall(
				controlSocket(ctx.paths),
				mgr.foxEnv.FOX_SESSION_TOKEN,
				"create",
				{ prompt: "part" },
			)) as { sessionId: string };
			opened.push(w.sessionId);
			const wInit = await initOf(w.sessionId);
			assert.ok(wInit.foxEnv?.FOX_SESSION_TOKEN, "worker token");
			const r2 = await manual(wInit.foxEnv, args);
			assert.notEqual(r2.code, 0);
			assert.match(r2.stderr, /only the ticket's own session/);
			assert.deepEqual(steps(t2.id), []);
			assert.deepEqual(steps(started.id), startedBefore);
		});

		test("at the limit of 20 steps the session's ticket manual and the owner's add are refused naming the limit; the steps stay as they were [FOX-75 AC3]", async () => {
			const { id, init } = started;
			const kept = steps(id);
			const full = Array.from({ length: 20 }, (_, i) =>
				seedStep(i + 1, i % 2 ? "after" : "before"),
			);
			tamper(id, (t) => {
				(t as unknown as { manualSteps: StoredManualStep[] }).manualSteps =
					full;
			});
			try {
				const r = await manual(init.foxEnv, [
					"--title",
					"第 21 筆",
					"--note",
					"n",
				]);
				assert.notEqual(r.code, 0);
				assert.match(r.stderr, /20/);
				const api = await manualApi(ctx.base, "POST", id, "", {
					title: "第 21 筆",
					note: "n",
					when: "before",
				});
				assert.equal(api.status, 400);
				assert.match(api.body.error ?? "", /20/);
				assert.throws(
					() =>
						(tickets as unknown as ManualStore).addManualStep(
							id,
							{ title: "第 21 筆", note: "n", when: "after" },
							"user",
						),
					/20/,
				);
				assert.deepEqual(steps(id), full);
			} finally {
				tamper(id, (t) => {
					(t as unknown as { manualSteps: StoredManualStep[] }).manualSteps =
						kept;
				});
			}
		});

		test("a started ticket's system prompt says things outside the repo that need the owner's hands go to ticket manual with --when before|after, not followup or blocker [FOX-75 AC11]", async () => {
			const prompt = ticketPromptOf(started.init.argv);
			assert.match(
				prompt,
				/ticket manual --title T --note N \[--when before\|after\]/,
			);
			const lines = prompt
				.split("\n")
				.filter((l) => /ticket manual|manual step/i.test(l))
				.join("\n");
			assert.match(lines, /before/);
			assert.match(lines, /after/);
			assert.match(lines, /followup/);
			assert.match(lines, /blocker/);
			assert.match(lines, /\bnot\b/);
		});
	});

	describe("manual steps in the 工單 tab and the owner API (FOX-75)", () => {
		before(quietNova);
		let repo: string;
		const opened: string[] = [];
		const page = async () => (await ctx.ticketsPage()).page;
		/** A ticket in `status` with `seeded` steps (review gets a delivery). */
		const make = (
			title: string,
			status: Ticket["status"],
			seeded: StoredManualStep[],
		) => {
			const id = tickets.create(
				{
					title,
					repo,
					story: "s",
					acceptance: ["Given a，When b，Then c"],
				},
				"user",
			).id;
			tamper(id, (t) => {
				t.status = status;
				if (status === "review") {
					t.delivery = {
						branch: `fox/m${String(id).padStart(7, "0")}`,
						head: "b".repeat(40),
						at: t.createdAt,
					};
					t.ranOn = "nova";
				}
				(t as unknown as { manualSteps: StoredManualStep[] }).manualSteps =
					seeded;
			});
			return id;
		};

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = gitRepo(listed(join(ctx.tmp, "manual-ui-repo")));
		});
		after(async () => {
			for (const sessionId of opened)
				await ctx.device.command("session.close", { sessionId });
		});

		test("checking a step marks it done with a time that survives a reload; unchecking makes it undone again [FOX-75 AC4]", async () => {
			const id = make("勾選", "review", [seedStep(1, "after")]);
			const p = await page();
			await openTicket(p, id);
			const box = manualItem(p, "M1").locator("input[type=checkbox]");
			await box.waitFor();
			assert.equal(await box.isChecked(), false);
			await box.click();
			const done = await waitFor(
				() => steps(id)[0]?.doneAt,
				"M1 done in the store",
			);
			assert.ok(!Number.isNaN(Date.parse(done)), done);
			assert.ok(
				tickets.events(id).some((e) => e.kind === "manual"),
				"a manual event",
			);
			await manualItem(p, "M1").filter({ hasText: "done " }).waitFor();
			await openTicket(p, id);
			await manualItem(p, "M1").waitFor();
			assert.equal(
				await manualItem(p, "M1").locator("input[type=checkbox]").isChecked(),
				true,
			);
			assert.match((await manualItem(p, "M1").textContent()) ?? "", /done /);
			await manualItem(p, "M1").locator("input[type=checkbox]").click();
			await waitFor(
				() => steps(id)[0] && steps(id)[0].doneAt === undefined,
				"M1 undone in the store",
			);
			await openTicket(p, id);
			await manualItem(p, "M1").waitFor();
			assert.equal(
				await manualItem(p, "M1").locator("input[type=checkbox]").isChecked(),
				false,
			);
			assert.doesNotMatch(
				(await manualItem(p, "M1").textContent()) ?? "",
				/done /,
			);
		});

		test("the owner adds a before step in a review ticket's detail: it gets the next id, not done, by the owner, and is still there after a reload [FOX-75 AC5]", async () => {
			const id = make("新增", "review", [
				seedStep(1, "after", { by: "a1b2c3d4-0000-4000-8000-000000000000" }),
			]);
			const p = await page();
			await openTicket(p, id);
			const form = manualAdd(p);
			await form.waitFor();
			await form.locator('input[name="title"]').fill("Cloudflare 加路由");
			await form
				.locator('textarea[name="note"]')
				.fill("在 dashboard 加 hostname");
			await form.locator('select[name="when"]').selectOption("before");
			await button(form, "Add manual step").click();
			const m2 = await waitFor(
				() => steps(id).find((s) => s.id === "M2"),
				"M2 stored",
			);
			assert.deepEqual(
				{ ...m2, createdAt: undefined },
				{
					id: "M2",
					title: "Cloudflare 加路由",
					note: "在 dashboard 加 hostname",
					when: "before",
					by: "user",
					createdAt: undefined,
				},
			);
			assert.ok(
				tickets.events(id).some((e) => e.kind === "manual" && e.by === "user"),
				"a manual event by the owner",
			);
			await openTicket(p, id);
			const row = manualItem(p, "M2");
			await row.waitFor();
			const text = (await row.textContent()) ?? "";
			assert.match(text, /M2 Cloudflare 加路由/);
			assert.match(text, /在 dashboard 加 hostname/);
			assert.match(text, /Before accept/);
			assert.match(text, /added by the owner/);
			assert.equal(
				await row.locator("input[type=checkbox]").isChecked(),
				false,
			);
			assert.match(
				(await manualItem(p, "M1").textContent()) ?? "",
				/recorded by the session/,
			);
		});

		test("the owner deletes a step: it is gone from the detail and after a reload, the others keep their ids, and the next add gets a new one [FOX-75 AC6]", async () => {
			const id = make("Delete", "running", [
				seedStep(1, "before"),
				seedStep(2, "after"),
				seedStep(3, "before"),
			]);
			const p = await page();
			await openTicket(p, id);
			await manualItem(p, "M2").waitFor();
			await button(manualItem(p, "M2"), "Delete").click();
			await waitFor(() => steps(id).length === 2, "M2 deleted in the store");
			assert.deepEqual(
				steps(id).map((s) => s.id),
				["M1", "M3"],
			);
			await manualItem(p, "M2").waitFor({ state: "detached" });
			await openTicket(p, id);
			await manualItem(p, "M3").waitFor();
			assert.equal(await manualItem(p, "M2").count(), 0);
			assert.deepEqual(
				await manualItems(p).evaluateAll((ds) =>
					ds.map((d) => (d as HTMLElement).dataset.manual),
				),
				["M1", "M3"],
			);
			assert.match(
				(await manualItem(p, "M3").textContent()) ?? "",
				/M3 步驟 3/,
			);
			const add = await manualApi(ctx.base, "POST", id, "", {
				title: "再加一筆",
				note: "n",
				when: "after",
			});
			assert.equal(add.status, 200, String(add.body.error));
			assert.deepEqual(
				steps(id).map((s) => s.id),
				["M1", "M3", "M4"],
			);
		});

		test("a cancelled ticket's steps are listed with no add form, no 刪除 and disabled checkboxes; the API and the store refuse add, check and delete [FOX-75 AC7]", async () => {
			const id = make("Cancelled", "cancelled", [seedStep(1, "before")]);
			const kept = steps(id);
			const p = await page();
			const restore = await showAllStatuses(p);
			try {
				await openTicket(p, id);
				await ticketDetail(p)
					.getByRole("heading", { name: "Manual steps" })
					.waitFor();
				await manualItem(p, "M1").waitFor();
				assert.equal(await manualAdd(p).count(), 0);
				assert.equal(await button(manualItem(p, "M1"), "Delete").count(), 0);
				assert.equal(
					await manualItem(p, "M1")
						.locator("input[type=checkbox]")
						.isDisabled(),
					true,
				);
				const add = await manualApi(ctx.base, "POST", id, "", {
					title: "t",
					note: "n",
					when: "before",
				});
				assert.equal(add.status, 400);
				assert.match(add.body.error ?? "", /cancelled/);
				const check = await manualApi(ctx.base, "POST", id, "/M1", {
					done: true,
				});
				assert.equal(check.status, 400);
				const del = await manualApi(ctx.base, "DELETE", id, "/M1");
				assert.equal(del.status, 400);
				const store = tickets as unknown as ManualStore;
				assert.throws(
					() =>
						store.addManualStep(
							id,
							{ title: "t", note: "n", when: "after" },
							"user",
						),
					/cancelled/,
				);
				assert.throws(
					() => store.setManualStepDone(id, "M1", true, "user"),
					/cancelled/,
				);
				assert.throws(
					() => store.deleteManualStep(id, "M1", "user"),
					/cancelled/,
				);
				assert.deepEqual(steps(id), kept);
			} finally {
				await restore();
			}
		});

		test("a review ticket with undone before steps has 驗收 off with 「還有 N 個驗收前人工步驟未完成」; checking them all turns it on [FOX-75 AC8]", async () => {
			const id = make("Before accept", "review", [
				seedStep(1, "before"),
				seedStep(2, "before"),
				seedStep(3, "after"),
			]);
			const p = await page();
			await openTicket(p, id);
			const go = button(ticketDetail(p), "Accept (merge + deploy)");
			await go.waitFor();
			await detailPending(p)
				.filter({ hasText: "2 manual steps before accept not done yet" })
				.waitFor();
			assert.equal(await go.isDisabled(), true);
			await manualItem(p, "M1").locator("input[type=checkbox]").click();
			await waitFor(() => steps(id)[0]?.doneAt, "M1 done");
			await detailPending(p)
				.filter({ hasText: "1 manual step before accept not done yet" })
				.waitFor();
			assert.equal(await go.isDisabled(), true);
			await manualItem(p, "M2").locator("input[type=checkbox]").click();
			await waitFor(() => steps(id)[1]?.doneAt, "M2 done");
			// The after step does not hold 驗收.
			await waitFor(async () => !(await go.isDisabled()), "驗收 enabled");
			assert.equal(await detailPending(p).count(), 0);
		});

		test("ticking two steps in quick succession saves both [FOX-75 AC4]", async () => {
			const id = make("連勾", "review", [
				seedStep(1, "before"),
				seedStep(2, "before"),
			]);
			const p = await page();
			await openTicket(p, id);
			await manualItem(p, "M2").waitFor();
			await manualItem(p, "M1").locator("input[type=checkbox]").click();
			await manualItem(p, "M2").locator("input[type=checkbox]").click();
			await waitFor(
				() => steps(id).every((m) => m.doneAt),
				"both steps done in the store",
			);
		});

		test("標記完成（不 merge） is refused too while a before step is open [FOX-75 AC8]", async () => {
			const id = make("驗收前（標記完成）", "review", [seedStep(1, "before")]);
			const res = await fetch(
				`${ctx.base.replace(/^ws:/, "http:")}/admin/api/tickets/${id}/status`,
				{
					method: "POST",
					headers: {
						...(await ownerHeaders()),
						"X-Fox": "1",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ to: "done", unmerged: true }),
				},
			);
			assert.equal(res.status, 400);
			assert.match(
				((await res.json()) as { error: string }).error,
				/1 manual step\(s\) before accept not done yet/,
			);
			assert.equal(tickets.get(id)?.status, "review");
		});

		test("a signed ticket.accept from a page that missed the step is refused by the runner too: the ticket stays in review [FOX-75 AC8]", async () => {
			const id = make("驗收前（runner 擋）", "review", [seedStep(1, "before")]);
			const acc = await ctx.device.command("ticket.accept", { ticket: id });
			assert.equal(acc.ok, true, acc.error ?? "");
			await waitFor(
				() =>
					tickets
						.events(id)
						.some((e) =>
							/Accept failed: 1 manual step\(s\) before accept not done yet/.test(
								e.text,
							),
						),
				"驗收 refused for the open before step",
				15_000,
			);
			assert.equal(tickets.get(id)?.status, "review");
		});

		test("a done ticket with undone after steps shows 「待人工 N」 in the list; it goes once they are checked [FOX-75 AC9]", async () => {
			const id = make("After accept", "done", [
				seedStep(1, "after"),
				seedStep(2, "after"),
				seedStep(3, "before"),
				seedStep(4, "after", { doneAt: new Date(0).toISOString() }),
			]);
			const p = await page();
			const restore = await showAllStatuses(p);
			try {
				await reloadTickets(p);
				await ticketRow(p, id).waitFor();
				await listPending(p, id)
					.filter({ hasText: "2 manual steps left" })
					.waitFor();
				for (const mid of ["M1", "M2"]) {
					const r = await manualApi(ctx.base, "POST", id, `/${mid}`, {
						done: true,
					});
					assert.equal(r.status, 200, String(r.body.error));
				}
				await reloadTickets(p);
				await ticketRow(p, id).waitFor();
				await listPending(p, id).waitFor({ state: "detached" });
				assert.equal(await listPending(p, id).count(), 0);
			} finally {
				await restore();
			}
		});

		test("adding, checking and deleting steps on an approved ticket keeps its start grant: same authorization and specHash, and 開工 still starts it [FOX-75 AC10]", async () => {
			const id = tickets.create(
				{
					title: "授權不變",
					repo,
					story: "s",
					acceptance: ["Given a，When b，Then c"],
				},
				"user",
			).id;
			await approve(id);
			const auth = (tickets.get(id) as Ticket).authorization;
			assert.ok(auth, "approved");
			const add = await manualApi(ctx.base, "POST", id, "", {
				title: "a",
				note: "n",
				when: "before",
			});
			assert.equal(add.status, 200, String(add.body.error));
			const add2 = await manualApi(ctx.base, "POST", id, "", {
				title: "b",
				note: "n",
				when: "after",
			});
			assert.equal(add2.status, 200, String(add2.body.error));
			const check = await manualApi(ctx.base, "POST", id, "/M1", {
				done: true,
			});
			assert.equal(check.status, 200, String(check.body.error));
			const del = await manualApi(ctx.base, "DELETE", id, "/M2");
			assert.equal(del.status, 200, String(del.body.error));
			const t = tickets.get(id) as Ticket;
			assert.equal(t.status, "ready");
			assert.deepEqual(t.authorization, auth);
			assert.equal(
				await specHash(t),
				(auth as { body: { specHash: string } }).body.specHash,
			);
			assert.equal(
				tickets.events(id).filter((e) => e.kind === "manual").length,
				4,
			);
			const ack = await waitFor(async () => {
				const r = await ctx.device.command("session.create", {
					cwd: repo,
					prompt: "go",
					ticket: id,
				});
				return /another ticket is starting/.test(r.error ?? "") ? undefined : r;
			}, `start ticket ${id}`);
			assert.equal(ack.ok, true, ack.error ?? "");
			opened.push((ack.result as { sessionId: string }).sessionId);
			await waitFor(
				() => tickets.get(id)?.status === "running",
				"ticket running",
			);
		});
	});
}
