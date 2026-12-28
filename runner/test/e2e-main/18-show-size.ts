/**
 * `ticket show` answers fit MAX_FRAME (FOX-119): over budget, event texts are
 * cut to 2,000 chars and marked, then the oldest events are left out and
 * counted; a ticket too big on its own is refused at once. A module of
 * e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { MAX_FRAME, type Ticket, type TicketEvent } from "@fox/shared";
import { acceptKit, type MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { gitRepo, runnerCli } from "../fixtures/util.ts";

type Env = Record<string, string>;
interface ShownEvent {
	kind: string;
	text: string;
	by: string;
	truncated?: boolean;
	textLength?: number;
}
interface Shown {
	ticket: Ticket & Record<string, unknown>;
	events: ShownEvent[];
	dependencies: unknown[];
	omittedEvents?: number;
}

/** What a cut event keeps of its text. */
const CUT = 2000;
const SHOW_N = 50;
/** Well under the runner's 15 s wait for a hub answer. */
const QUICK_MS = 8000;

export function register(ctx: MainCtx) {
	const { listed, quietNova, tickets } = ctx;
	describe("ticket show answers fit a frame (FOX-119)", () => {
		before(quietNova);
		let repo: string;
		const kit = acceptKit(ctx, () => repo);
		const opened: string[] = [];
		const seed = "show-size-seed";

		before(() => {
			repo = gitRepo(listed(join(ctx.tmp, "show-size")));
		});
		after(async () => {
			for (const sessionId of opened)
				await ctx.device.command("session.close", { sessionId });
		});

		/** A ticket session started on a ticket of its own (title), with its env. */
		const startSession = async (title: string) => {
			const s = await kit.startTicket(title);
			opened.push(s.sid);
			const init = await sessionInit(ctx.device, s.sid);
			return { id: s.id, sid: s.sid, env: init.foxEnv as Env };
		};
		/** One reader (a ticket session on another ticket), shared lazily. */
		let readerP: ReturnType<typeof startSession> | undefined;
		const reader = () => {
			readerP ??= startSession("Show size reader");
			return readerP;
		};

		const make = (title: string, story = "s") =>
			tickets.create(
				{ title, repo, story, acceptance: ["a"], weight: "light" },
				"user",
			).id;
		const progress = (id: number, n: number, len: number, tag: string) => {
			for (let i = 1; i <= n; i++) {
				const head = `${tag} ${i} `;
				tickets.sessionOp(id, seed, "progress", {
					text: head + "p".repeat(len - head.length),
				});
			}
		};
		const timed = async (env: Env, args: string[]) => {
			const t0 = Date.now();
			const r = await runnerCli(env, ["ticket", ...args]);
			return { ...r, ms: Date.now() - t0 };
		};
		/** Shown events are the newest of `all`, in order; long ones cut and marked. */
		const checkEvents = (shown: ShownEvent[], all: TicketEvent[]) => {
			const tail = all.slice(-shown.length);
			assert.ok(shown.length > 0, "some events shown");
			assert.deepEqual(
				shown.map((e) => e.kind),
				tail.map((e) => e.kind),
				"the newest events, in order",
			);
			shown.forEach((e, i) => {
				const full = tail[i].text;
				if (full.length > CUT) {
					assert.equal(e.truncated, true, `event ${i} marked truncated`);
					assert.equal(e.textLength, full.length, `event ${i} textLength`);
					assert.equal(e.text, full.slice(0, CUT), `event ${i} cut text`);
				} else {
					assert.equal(e.text, full, `event ${i} text whole`);
					assert.ok(!("truncated" in e), `event ${i} not marked`);
				}
			});
		};

		test("another ticket's session runs ticket show N on a ticket whose newest 50 events are 20,000-char progress notes: it answers before 15 s with the ticket and its events, long texts cut and marked truncated [FOX-119 AC1]", async () => {
			const r = await reader();
			const id = make("Show size many long notes");
			progress(id, 55, 20_000, "note");
			const all = tickets.events(id);
			assert.ok(
				JSON.stringify(all.slice(-SHOW_N)).length > MAX_FRAME,
				"the newest 50 events alone exceed MAX_FRAME",
			);
			const res = await timed(r.env, ["show", String(id)]);
			assert.equal(res.code, 0, `ticket show ${id}: ${res.stderr}`);
			assert.ok(res.ms < 15_000, `answered in ${res.ms} ms`);
			const out = JSON.parse(res.stdout) as Shown;
			assert.equal(out.ticket.id, id);
			assert.equal(out.ticket.title, "Show size many long notes");
			assert.equal(out.events.length, SHOW_N, "all 50 fit once cut");
			checkEvents(out.events, all);
			assert.ok(out.events.every((e) => e.truncated === true));
		});

		test("a ticket session whose own ticket has over a hundred 20,000-char progress notes runs ticket show: it answers before 15 s; the hub's answer has the newest events and counts any it left out [FOX-119 AC2]", async () => {
			const own = await startSession("Show size own long notes");
			progress(own.id, 120, 20_000, "own");
			const all = tickets.events(own.id);
			const res = await timed(own.env, ["show"]);
			assert.equal(res.code, 0, `ticket show: ${res.stderr}`);
			assert.ok(res.ms < 15_000, `answered in ${res.ms} ms`);
			// D1: the CLI still prints the ticket only.
			const printed = JSON.parse(res.stdout) as Ticket &
				Record<string, unknown>;
			assert.equal(printed.id, own.id);
			assert.ok(!("events" in printed), "no events in the CLI output");

			// The hub's answer the runner gets (all events asked for).
			const t0 = Date.now();
			const answer = (await ctx.runner.ticketCall(
				own.id,
				own.sid,
				"show",
				{},
			)) as Shown;
			assert.ok(Date.now() - t0 < 15_000);
			assert.ok(JSON.stringify(answer).length <= MAX_FRAME, "within a frame");
			assert.equal(answer.ticket.id, own.id);
			checkEvents(answer.events, all);
			assert.equal(
				answer.events.at(-1)?.text,
				all.at(-1)?.text.slice(0, CUT),
				"the newest event is there",
			);
			assert.equal(
				answer.events.length + (answer.omittedEvents ?? 0),
				all.length,
				"every event either shown or counted as left out",
			);
		});

		test("ticket show N of a ticket whose own fields are large (50,000-char story, 50 followups of 10,000 chars, long decisions) and with many long events: the answer arrives within MAX_FRAME, the oldest events left out and counted [FOX-119 AC3]", async () => {
			const r = await reader();
			const id = make("Show size big fields", "s".repeat(50_000));
			for (let i = 1; i <= 50; i++)
				tickets.sessionOp(id, seed, "followup", {
					title: `Big followup ${i}`,
					note: "f".repeat(10_000),
				});
			// Enough that the ticket alone nearly fills a frame, so even cut
			// events cannot all fit, yet the ticket alone still does.
			for (let i = 1; i <= 19; i++)
				tickets.sessionOp(id, seed, "decision", {
					what: `Big decision ${i}`,
					why: "w".repeat(10_000),
					options: "o".repeat(10_000),
				});
			progress(id, 200, 20_000, "big");
			const size = JSON.stringify(tickets.get(id)).length;
			assert.ok(
				size > 900_000 && size < 960_000,
				`the ticket alone is ${size} chars`,
			);
			const all = tickets.events(id);
			const res = await timed(r.env, ["show", String(id)]);
			assert.equal(res.code, 0, `ticket show ${id}: ${res.stderr}`);
			assert.ok(res.ms < 15_000, `answered in ${res.ms} ms`);
			const out = JSON.parse(res.stdout) as Shown;
			assert.ok(JSON.stringify(out).length <= MAX_FRAME, "within a frame");
			assert.equal(out.ticket.id, id);
			assert.equal(out.ticket.story.length, 50_000);
			assert.equal(out.ticket.followups.length, 50);
			checkEvents(out.events, all);
			assert.ok(
				typeof out.omittedEvents === "number" && out.omittedEvents > 0,
				`omittedEvents: ${out.omittedEvents}`,
			);
			assert.equal(
				out.events.length + out.omittedEvents,
				SHOW_N,
				"of the newest 50, every one shown or counted",
			);
		});

		test("ticket show N of a ticket that alone serializes past MAX_FRAME (many long decisions) fails within a few seconds, saying the answer is too big, not that the hub did not answer [FOX-119 AC4]", async () => {
			const r = await reader();
			const id = make("Show size huge decisions");
			for (let i = 1; i <= 60; i++)
				tickets.sessionOp(id, seed, "decision", {
					what: `Huge decision ${i}`,
					why: "w".repeat(10_000),
					options: "o".repeat(10_000),
				});
			assert.ok(JSON.stringify(tickets.get(id)).length > MAX_FRAME);
			const res = await timed(r.env, ["show", String(id)]);
			assert.notEqual(res.code, 0, "ticket show fails");
			assert.ok(res.ms < QUICK_MS, `failed after ${res.ms} ms`);
			assert.match(res.stderr, /too (big|large)/i);
			assert.doesNotMatch(res.stderr, /did not answer/);
		});

		test("ticket show and ticket show N of a normal-sized ticket answer as before: whole event texts, no truncated mark, no omittedEvents [FOX-119 AC5]", async () => {
			const r = await reader();
			const id = make("Show size normal");
			progress(id, 5, 300, "small");
			const all = tickets.events(id);
			const res = await timed(r.env, ["show", String(id)]);
			assert.equal(res.code, 0, `ticket show ${id}: ${res.stderr}`);
			const out = JSON.parse(res.stdout) as Shown;
			assert.equal(out.ticket.id, id);
			assert.ok(!("omittedEvents" in out));
			assert.deepEqual(
				out.events.map((e) => [e.kind, e.text]),
				all.map((e) => [e.kind, e.text]),
			);
			for (const e of out.events) {
				assert.ok(!("truncated" in e));
				assert.ok(!("textLength" in e));
			}

			// Its own ticket: the CLI prints the ticket only (D1); the hub's
			// answer carries every event whole.
			progress(r.id, 3, 300, "own small");
			const mine = await timed(r.env, ["show"]);
			assert.equal(mine.code, 0, `ticket show: ${mine.stderr}`);
			const printed = JSON.parse(mine.stdout) as Ticket &
				Record<string, unknown>;
			assert.equal(printed.id, r.id);
			assert.ok(!("events" in printed));
			assert.ok(!("omittedEvents" in printed));
			const answer = (await ctx.runner.ticketCall(
				r.id,
				r.sid,
				"show",
				{},
			)) as Shown;
			assert.ok(!("omittedEvents" in answer));
			assert.deepEqual(
				answer.events.map((e) => [e.kind, e.text]),
				tickets.events(r.id).map((e) => [e.kind, e.text]),
			);
			for (const e of answer.events) assert.ok(!("truncated" in e));
		});
	});
}
