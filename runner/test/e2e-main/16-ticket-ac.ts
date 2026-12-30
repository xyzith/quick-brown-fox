/**
 * FOX-104: `ticket ac ACn --checked --note N` / `--unchecked`, the review
 * check a refactor or docs ticket's own session records per criterion, and
 * the hand-in that waits for every one. A module of e2e-main.test.ts
 * (FOX-67). Helpers: fixtures/ticket-kind.ts.
 */

import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { SessionHistory, Ticket } from "@fox/shared";
import { controlSocket } from "../../src/paths.ts";
import { workerCall } from "../../src/worker-cli.ts";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import {
	criterionRow,
	kindDraft,
	startKindTicket,
	ticketAc,
} from "../fixtures/ticket-kind.ts";
import { openTicket } from "../fixtures/tickets-ui.ts";
import { git, gitRepo, runnerCli, waitFor } from "../fixtures/util.ts";

const REVIEW_CHECKED = /Review-checked/;

export function register(ctx: MainCtx) {
	const { listed, quietNova, startPlanner, tickets, ticketsPage } = ctx;
	/** A ticket's criteria as stored, as text (field names aside). */
	const acsOf = (id: number) =>
		JSON.stringify((tickets.get(id) as Ticket).acceptance);
	const acOf = (id: number, ac: string) =>
		JSON.stringify(
			(tickets.get(id) as Ticket).acceptance.find((c) => c.id === ac),
		);
	/** A refusal of the ticket ac command itself, not of its spelling. */
	const refused = (r: { code: number | null; stderr: string }) => {
		assert.notEqual(r.code, 0, "refused");
		assert.doesNotMatch(
			r.stderr,
			/unknown ticket command|unknown argument/,
			"ticket ac is a known command",
		);
	};

	describe("ticket ac and the review-checked hand-in (FOX-104)", () => {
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
			repo = gitRepo(listed(join(ctx.tmp, "ticket-ac-repo")));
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

		/** A `kind` draft with criteria AC1, AC2 (or `n` of them), started. */
		const started = async (kind: string, title: string, n = 2) => {
			const d = await kindDraft(planner.env, {
				title,
				criteria: Array.from(
					{ length: n },
					(_, i) => `Given step ${i + 1}, When read, Then understood`,
				),
				kind,
			});
			assert.equal(d.code, 0, d.stderr);
			const id = d.id as number;
			made.push(id);
			const s = await startKindTicket(ctx, repo, id);
			opened.push(s.sessionId);
			return { id, ...s };
		};

		test("a running docs ticket's session: ticket ac AC1 --checked --note N marks AC1 review-checked with N and logs an event; the detail shows Review-checked and N beside AC1 only; --unchecked takes it back; a refactor ticket's session may too [FOX-104 AC8]", async () => {
			const t = await started("docs", "AC check docs");
			const note = "Cold read report §2 names the intent and the steps";
			const before = acOf(t.id, "AC2");
			const events = tickets.events(t.id).length;
			const r = await ticketAc(t.env, ["AC1", "--checked", "--note", note]);
			assert.equal(r.code, 0, r.stderr);
			assert.ok(acOf(t.id, "AC1").includes(note), "AC1 keeps the note");
			assert.equal(acOf(t.id, "AC2"), before, "AC2 untouched");
			const after1 = tickets.events(t.id);
			assert.ok(after1.length > events, "an event");
			assert.match(after1.at(-1)?.text ?? "", /AC1/);
			const show = await runnerCli(t.env, ["ticket", "show"]);
			assert.equal(show.code, 0, show.stderr);
			assert.ok(
				JSON.stringify(
					(JSON.parse(show.stdout) as Ticket).acceptance.find(
						(c) => c.id === "AC1",
					),
				).includes(note),
				"ticket show carries it",
			);

			const { page: p } = await ticketsPage();
			await openTicket(p, t.id);
			await criterionRow(p, "AC1")
				.filter({ hasText: REVIEW_CHECKED })
				.filter({ hasText: note })
				.waitFor();
			assert.equal(
				await criterionRow(p, "AC2")
					.filter({ hasText: REVIEW_CHECKED })
					.count(),
				0,
			);

			const checked = acOf(t.id, "AC1");
			const back = await ticketAc(t.env, ["AC1", "--unchecked"]);
			assert.equal(back.code, 0, back.stderr);
			assert.notEqual(acOf(t.id, "AC1"), checked, "taken back");
			assert.ok(tickets.events(t.id).length > after1.length, "an event");
			await openTicket(p, t.id);
			await criterionRow(p, "AC1").waitFor();
			assert.equal(
				await criterionRow(p, "AC1")
					.filter({ hasText: REVIEW_CHECKED })
					.count(),
				0,
			);
			tickets.setStatusByUser(t.id, "cancelled");

			const rf = await started("refactor", "AC check refactor", 1);
			const rr = await ticketAc(rf.env, [
				"AC1",
				"--checked",
				"--note",
				"refactor-note-1",
			]);
			assert.equal(rr.code, 0, rr.stderr);
			assert.ok(
				acOf(rf.id, "AC1").includes("refactor-note-1"),
				"refactor AC1 checked",
			);
			tickets.setStatusByUser(rf.id, "cancelled");
		});

		test("ticket ac is refused with the reason, criteria unchanged, for a feature or bug ticket's session and for a manager, a worker or a planner; the docs ticket's own session may [FOX-104 AC9]", async () => {
			const args = ["AC1", "--checked", "--note", "should not stick"];
			for (const kind of ["feature", "bug"]) {
				const t = await started(kind, `AC refuse ${kind}`);
				const before = acsOf(t.id);
				const r = await ticketAc(t.env, args);
				refused(r);
				assert.match(r.stderr, new RegExp(kind), `names the kind: ${r.stderr}`);
				assert.match(r.stderr, /refactor|docs/, "says which kinds use it");
				assert.equal(acsOf(t.id), before, `${kind}: criteria unchanged`);
				tickets.setStatusByUser(t.id, "cancelled");
			}

			const d = await started("docs", "AC refuse roles");
			const before = acsOf(d.id);
			// A plain manager: no ticket.
			const m = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "x",
				manager: true,
			});
			assert.equal(m.ok, true, m.error ?? "");
			const mid = (m.result as { sessionId: string }).sessionId;
			opened.push(mid);
			const mgr = await sessionInit(ctx.device, mid);
			refused(await ticketAc(mgr.foxEnv, args));
			// The manager bound to the docs ticket, as older ticket managers
			// were (meta names the ticket).
			await waitFor(async () => {
				const h = await ctx.device.request<SessionHistory, "session.history">(
					"session.history",
					{ sessionId: mid, fromSeq: 0 },
				);
				return h.events.some(
					(e) => (e.event as { type: string }).type === "result",
				);
			}, "the manager's first turn");
			const metaPath = join(ctx.paths.stateDir, "sessions", mid, "meta.json");
			await waitFor(async () => {
				const meta = JSON.parse(await readFile(metaPath, "utf8"));
				if (meta.ticket === d.id) return true;
				await writeFile(
					`${metaPath}.tmp`,
					JSON.stringify({ ...meta, ticket: d.id }),
				);
				await rename(`${metaPath}.tmp`, metaPath);
			}, "the manager's meta names the ticket");
			const rm = await ticketAc(mgr.foxEnv, args);
			refused(rm);
			assert.match(rm.stderr, /own session|manager/, rm.stderr);
			// Its worker, on the same ticket.
			const w = (await workerCall(
				controlSocket(ctx.paths),
				mgr.foxEnv.FOX_SESSION_TOKEN,
				"create",
				{ prompt: "part" },
			)) as { sessionId: string };
			opened.push(w.sessionId);
			const wInit = await sessionInit(ctx.device, w.sessionId);
			const rw = await ticketAc(wInit.foxEnv, args);
			refused(rw);
			assert.match(rw.stderr, /own session|worker/, rw.stderr);
			// The planner.
			const rp = await ticketAc(planner.env, args);
			refused(rp);
			assert.equal(acsOf(d.id), before, "criteria unchanged");
			// The ticket's own session may.
			const own = await ticketAc(d.env, args);
			assert.equal(own.code, 0, own.stderr);
			assert.notEqual(acsOf(d.id), before);
			tickets.setStatusByUser(d.id, "cancelled");
		});

		test("a docs (or refactor) ticket with AC2 not review-checked: ticket status review is refused naming AC2 and the ticket stays running; once every criterion is checked it is handed in [FOX-104 AC10]", async () => {
			for (const kind of ["docs", "refactor"]) {
				const t = await started(kind, `AC hand-in ${kind}`);
				await writeFile(join(t.wtPath, `${kind}.md`), "x\n");
				git(t.wtPath, "add", ".");
				git(t.wtPath, "commit", "-qm", `${kind} change`);
				const one = await ticketAc(t.env, ["AC1", "--checked", "--note", "ok"]);
				assert.equal(one.code, 0, one.stderr);
				const early = await runnerCli(t.env, [
					"ticket",
					"status",
					"review",
					"--subject",
					"add the work",
				]);
				assert.notEqual(early.code, 0, `${kind}: refused`);
				assert.match(early.stderr, /\bAC2\b/, early.stderr);
				assert.doesNotMatch(early.stderr, /\bAC1\b/, "only the missing one");
				assert.equal(tickets.get(t.id)?.status, "running");
				assert.equal(tickets.get(t.id)?.delivery, undefined, "no hand-in");
				const two = await ticketAc(t.env, ["AC2", "--checked", "--note", "ok"]);
				assert.equal(two.code, 0, two.stderr);
				const done = await runnerCli(t.env, [
					"ticket",
					"status",
					"review",
					"--subject",
					"add the work",
				]);
				assert.equal(done.code, 0, done.stderr);
				assert.equal(tickets.get(t.id)?.status, "review");
				tickets.setStatusByUser(t.id, "cancelled");
			}
		});
	});
}
