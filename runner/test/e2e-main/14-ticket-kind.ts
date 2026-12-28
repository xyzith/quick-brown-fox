/**
 * FOX-104: a ticket's kind (feature | bug | refactor | docs): set by the
 * planner, read as feature for old rows, part of the signed spec, shown and
 * edited in the 工單 tab, explained in the planner's prompt. A module of
 * e2e-main.test.ts (FOX-67). Helpers: fixtures/ticket-kind.ts.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { AUTH_TYPE, signEnvelope, specHash, type Ticket } from "@fox/shared";
import { ownerHeaders } from "../fixtures/access.ts";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import {
	kindDraft,
	kindOf,
	setStoredKind,
	specHashWithKind,
	specHashWithoutKind,
	startKindTicket,
} from "../fixtures/ticket-kind.ts";
import {
	button,
	detailSub,
	openTicket,
	ticketDetail,
	ticketForm,
	ticketHead,
	ticketRow,
} from "../fixtures/tickets-ui.ts";
import { gitRepo, runnerCli, waitFor } from "../fixtures/util.ts";

export function register(ctx: MainCtx) {
	const { dbPath, listed, quietNova, startPlanner, tickets, ticketsPage } = ctx;
	const http = () => ctx.base.replace(/^ws:/, "http:");
	/** The owner's /admin/api/tickets…: status and parsed body. */
	const ticketApi = async (method: string, path: string, body?: unknown) => {
		const res = await fetch(`${http()}/admin/api/tickets${path}`, {
			method,
			headers: {
				...(await ownerHeaders()),
				"X-Fox": "1",
				"Content-Type": "application/json",
			},
			...(body !== undefined && { body: JSON.stringify(body) }),
		});
		const text = await res.text();
		let parsed: { ticket?: Ticket; error?: string } = {};
		try {
			parsed = JSON.parse(text);
		} catch {
			parsed = { error: text };
		}
		return { status: res.status, body: parsed };
	};

	describe("ticket kind (FOX-104)", () => {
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
			repo = gitRepo(listed(join(ctx.tmp, "kind-repo")));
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

		test("the planner's ticket draft create --kind bug (or JSON kind) makes a bug ticket; no kind makes a feature; a kind other than feature/bug/refactor/docs is refused with the reason and makes nothing [FOX-104 AC1]", async () => {
			const bug = await kindDraft(planner.env, {
				title: "Crash on reload",
				criteria: ["Given a reload, When the page loads, Then no crash"],
				kind: "bug",
			});
			assert.equal(bug.code, 0, bug.stderr);
			made.push(bug.id as number);
			assert.equal(kindOf(JSON.parse(bug.stdout)), "bug", "the CLI's answer");
			assert.equal(kindOf(tickets.get(bug.id as number)), "bug");

			const plain = await kindDraft(planner.env, {
				title: "Plain one",
				criteria: ["Given x, When y, Then z"],
			});
			assert.equal(plain.code, 0, plain.stderr);
			made.push(plain.id as number);
			assert.equal(kindOf(tickets.get(plain.id as number)), "feature");

			// JSON on stdin.
			const j = await runnerCli(
				planner.env,
				["ticket", "draft", "create", "-"],
				JSON.stringify({
					title: "Docs one",
					story: "S",
					acceptance: ["A"],
					weight: "light",
					kind: "docs",
				}),
			);
			assert.equal(j.code, 0, j.stderr);
			const jid = (JSON.parse(j.stdout) as { id: number }).id;
			made.push(jid);
			assert.equal(kindOf(tickets.get(jid)), "docs");
			const jr = await runnerCli(
				planner.env,
				["ticket", "draft", "create", "-"],
				JSON.stringify({
					title: "Refactor one",
					story: "S",
					acceptance: ["A"],
					kind: "refactor",
				}),
			);
			assert.equal(jr.code, 0, jr.stderr);
			const jrid = (JSON.parse(jr.stdout) as { id: number }).id;
			made.push(jrid);
			assert.equal(kindOf(tickets.get(jrid)), "refactor");

			// draft update --kind changes it while it is a draft.
			const up = await runnerCli(planner.env, [
				"ticket",
				"draft",
				"update",
				String(plain.id),
				"--kind",
				"refactor",
			]);
			assert.equal(up.code, 0, up.stderr);
			assert.equal(kindOf(tickets.get(plain.id as number)), "refactor");

			// A kind that is not one of the four: refused, saying which are.
			const count = tickets.list().length;
			for (const run of [
				() =>
					kindDraft(planner.env, {
						title: "Chore one",
						criteria: ["Given x, When y, Then z"],
						kind: "chore",
					}),
				() =>
					runnerCli(
						planner.env,
						["ticket", "draft", "create", "-"],
						JSON.stringify({
							title: "Chore two",
							story: "S",
							acceptance: ["A"],
							kind: "chore",
						}),
					),
			]) {
				const bad = await run();
				assert.notEqual(bad.code, 0, "refused");
				const said = `${bad.stderr}${bad.stdout}`;
				assert.match(said, /kind/i, said);
				for (const k of ["feature", "bug", "refactor", "docs"])
					assert.match(said, new RegExp(k), `${k} named: ${said}`);
			}
			assert.equal(tickets.list().length, count, "nothing made");
			const badUp = await runnerCli(planner.env, [
				"ticket",
				"draft",
				"update",
				String(plain.id),
				"--kind",
				"chore",
			]);
			assert.notEqual(badUp.code, 0);
			assert.match(`${badUp.stderr}${badUp.stdout}`, /kind/i);
			assert.equal(kindOf(tickets.get(plain.id as number)), "refactor");
		});

		test("a ready ticket stored before kinds (no kind in hub.db) with a grant signed over the spec as it was then: the hub reads it as feature, the grant still matches and the runner starts it [FOX-104 AC2]", async () => {
			const t0 = tickets.create(
				{
					title: "Old ticket",
					repo,
					story: "s",
					acceptance: ["Given an old ticket, When started, Then it runs"],
					weight: "light",
				},
				"user",
			);
			made.push(t0.id);
			setStoredKind(dbPath, t0.id, undefined);
			const t = tickets.get(t0.id) as Ticket;
			assert.equal(kindOf(t), "feature", "TicketStore reads it as feature");
			const api = await ticketApi("GET", `/${t0.id}`);
			assert.equal(api.status, 200);
			assert.equal(kindOf(api.body.ticket), "feature", "and so does the API");
			const oldHash = specHashWithoutKind(t);
			assert.equal(await specHash(t), oldHash, "feature: the hash as before");
			const grant = await signEnvelope(ctx.device.key, AUTH_TYPE, {
				v: 1,
				ticket: t0.id,
				specHash: oldHash,
			});
			tickets.setStatusByUser(t0.id, "ready", undefined, grant);
			// Still a row with no kind when the runner reads it.
			setStoredKind(dbPath, t0.id, undefined);
			const s = await startKindTicket(ctx, repo, t0.id, { approve: false });
			opened.push(s.sessionId);
			await waitFor(
				() => tickets.get(t0.id)?.status === "running",
				"running",
				15_000,
			);
			assert.equal(tickets.get(t0.id)?.blocker, undefined, "not refused");
			tickets.setStatusByUser(t0.id, "cancelled");
		});

		test("the draft editor changes a docs draft to bug; approved, the signed spec hash covers kind bug; once approved the kind changes only back in draft with a new approval, and a kind changed behind the grant is refused at start; list and detail show the kind label [FOX-104 AC3]", async () => {
			const d = await kindDraft(planner.env, {
				title: "Kind edit",
				criteria: ["Given the editor, When I pick a kind, Then it is saved"],
				kind: "docs",
			});
			assert.equal(d.code, 0, d.stderr);
			const id = d.id as number;
			made.push(id);
			const { page: p } = await ticketsPage();
			await openTicket(p, id);
			// The label of a docs ticket, in list and detail (D1: English).
			await ticketRow(p, id)
				.filter({ hasText: /\bDocs\b/ })
				.waitFor();
			await ticketDetail(p)
				.locator(".chat-head")
				.filter({ hasText: /\bDocs\b/ })
				.waitFor();

			await button(ticketDetail(p), "Edit").click();
			const f = ticketForm(p);
			await button(f, "Save").waitFor();
			const kindSel = f.getByLabel(/^(Kind|Type)$/);
			assert.equal(await kindSel.inputValue(), "docs");
			await kindSel.selectOption("bug");
			await button(f, "Save").click();
			await waitFor(() => kindOf(tickets.get(id)) === "bug", "saved as bug");
			await ticketHead(p, id).waitFor();
			await ticketDetail(p)
				.locator(".chat-head")
				.filter({ hasText: /\bBug\b/ })
				.waitFor();
			await ticketRow(p, id)
				.filter({ hasText: /\bBug\b/ })
				.waitFor();

			await button(ticketDetail(p), "Approve").click();
			await waitFor(() => tickets.get(id)?.status === "ready", "approved");
			await detailSub(p)
				.filter({ hasText: /^\S+ Approved/ })
				.waitFor();
			const t = tickets.get(id) as Ticket;
			const signed = t.authorization?.body.specHash;
			assert.equal(signed, specHashWithKind(t, "bug"), "kind in the hash");
			assert.notEqual(signed, specHashWithoutKind(t));
			assert.equal(await specHash(t), signed);

			// Approved: the kind is no longer editable…
			const spec = {
				title: t.title,
				repo: t.repo,
				story: t.story,
				acceptance: t.acceptance.map((c) => c.text),
				weight: t.weight,
			};
			const late = await ticketApi("PUT", `/${id}`, { ...spec, kind: "docs" });
			assert.ok(late.status >= 400, `refused: ${late.status}`);
			assert.equal(kindOf(tickets.get(id)), "bug");
			// …and a kind changed behind the grant does not start.
			setStoredKind(dbPath, id, "feature");
			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "go",
				ticket: id,
			});
			assert.equal(ack.ok, false, "refused");
			const blocked = await waitFor(() => {
				const x = tickets.get(id);
				return x?.status === "blocked" ? x : undefined;
			}, "blocked");
			assert.match(
				blocked.blocker?.need ?? "",
				/^Spec and signature do not match/,
			);
			assert.deepEqual(blocked.sessions, [planner.sessionId], "no session");
			// Back to draft: the kind changes, and a new approval signs it.
			setStoredKind(dbPath, id, "bug");
			tickets.setStatusByUser(id, "cancelled");
			tickets.setStatusByUser(id, "draft");
			const put = await ticketApi("PUT", `/${id}`, { ...spec, kind: "docs" });
			assert.equal(put.status, 200, put.body.error ?? "");
			assert.equal(kindOf(tickets.get(id)), "docs");
			const again = await ctx.approve(id);
			assert.equal(
				again.authorization?.body.specHash,
				specHashWithKind(again, "docs"),
			);
		});

		test("the planner's prompt explains the four kinds and --kind, does not ask refactor/docs criteria to be checkable by a new e2e test, and asks each docs criterion as an intent to understand plus a scenario to follow [FOX-104 AC11]", async () => {
			const prompt = ctx.systemPrompt(planner.argv);
			for (const k of ["feature", "bug", "refactor", "docs"])
				assert.match(prompt, new RegExp(`\\b${k}\\b`), k);
			assert.match(prompt, /--kind/);
			assert.match(prompt, /"kind"/, "the JSON form names kind");
			// The e2e rule no longer covers every kind.
			const e2eRule = prompt
				.split("\n")
				.filter((l) => /e2e|end-to-end/i.test(l))
				.join("\n");
			assert.match(
				e2eRule,
				/(refactor|docs)[^\n]*(not|no|except|exempt)|(not|no|except|exempt)[^\n]*(refactor|docs)/i,
				"refactor / docs criteria need no new e2e",
			);
			const docs = prompt
				.split("\n")
				.filter((l) => /\bdocs\b/.test(l) && /intent|意圖/i.test(l))
				.join("\n");
			assert.ok(docs, "a docs rule about the intent");
			assert.match(docs, /scenario|情境/i, "and a scenario to follow");
			assert.match(docs, /cold read/i, "for the cold read");
		});
	});
}
