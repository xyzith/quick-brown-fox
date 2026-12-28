/**
 * FOX-198: what the planner is told about splitting, and the check a ticket
 * session (and an old ticket manager) makes before it builds. A module of
 * e2e-main.test.ts. The size in the CLI's output: e2e-ticket-size.test.ts.
 */

import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { SessionHistory, SessionInfo } from "@fox/shared";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { ticketPromptOf } from "../fixtures/phase-docs.ts";
import { gitRepo, waitFor } from "../fixtures/util.ts";

const FIFTEEN = Array.from({ length: 15 }, (_, i) => `Part ${i + 1} works`);

export function register(ctx: MainCtx) {
	const { approve, listed, quietNova, startPlanner, systemPrompt, tickets } =
		ctx;
	describe("splitting and the check before building in the prompts (FOX-198)", () => {
		before(quietNova);
		let repo: string;
		const opened: string[] = [];
		/** Tickets this describe made; cancelled after, so none stays running. */
		const made: number[] = [];

		const bullets = (prompt: string) =>
			prompt.split("\n").filter((l) => l.startsWith("- "));
		/** The bullet of a prompt that starts with `start`. */
		const bullet = (prompt: string, start: string) => {
			const line = bullets(prompt).find((l) => l.startsWith(`- ${start}`));
			assert.ok(line, `a line starting "- ${start}"`);
			return line;
		};
		/** The whole prompt of a session's `n`th claude process. */
		const promptOf = (sessionId: string, n = 1) =>
			waitFor(async () => {
				const h = await ctx.device.request<SessionHistory, "session.history">(
					"session.history",
					{ sessionId, fromSeq: 0 },
				);
				const argvs = h.events
					.map((e) => (e.event as { argv?: string[] }).argv)
					.filter((a) => a !== undefined);
				return argvs.length >= n && ticketPromptOf(argvs[n - 1]);
			}, `claude #${n} of ${sessionId}`) as Promise<string>;
		const create = async (args: {
			prompt: string;
			ticket?: number;
			manager?: boolean;
		}) => {
			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				...args,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const { sessionId } = ack.result as { sessionId: string };
			opened.push(sessionId);
			return sessionId;
		};
		/** A ticket with 15 criteria whose one prerequisite is done. */
		const bigTicket = (title: string) => {
			const base = { repo, story: "As the owner I want it." };
			const dep = tickets.create(
				{ ...base, title: `Before ${title}`, acceptance: ["Do it"] },
				"user",
			).id;
			tickets.sessionOp(dep, "size-prompts", "status", { status: "review" });
			tickets.setStatusByUser(dep, "done");
			const { id } = tickets.create(
				{ ...base, title, acceptance: FIFTEEN, dependsOn: [dep] },
				"user",
			);
			made.push(id);
			return id;
		};
		/** Only an unfinished prerequisite is a blocker; no word on size. */
		const assertCheck = (line: string) => {
			assert.match(line, /prerequisite/i);
			assert.match(line, /not (yet )?(done|finished)|unfinished|isn't done/i);
			assert.match(line, /blocker/i);
			assert.doesNotMatch(
				line,
				/\bsize|too ?big|\bbig\b|large|\bsplit|criteri|\b\d+\b|cannot finish|can finish|booking/i,
			);
		};

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = gitRepo(listed(join(ctx.tmp, "size-prompts-repo")));
		});
		after(async () => {
			for (const sessionId of opened)
				await ctx.device.command("session.close", { sessionId });
			for (const id of made) tickets.setStatusByUser(id, "cancelled");
		});

		const plannerText = async () => {
			const p = await startPlanner(repo);
			opened.push(p.sessionId);
			return systemPrompt(p.argv);
		};

		test("the planner proposes a split on two occasions only: a concrete benefit of delivering apart it can name (easier review or a smaller scope is none), or the command's output says tooBig; no number of criteria [FOX-198 AC4]", async () => {
			const text = await plannerText();
			const split = bullet(text, "Propose splitting only when");
			const m = /\(a\)(.*?)\(b\)(.*)$/.exec(split);
			assert.ok(m, `occasions (a) and (b): ${split}`);
			assert.doesNotMatch(split, /\(c\)/, "no third occasion");
			const [, a, b] = m;
			assert.match(a, /benefit|gain|advantage/i);
			assert.match(a, /\b(name|say|state|point to)\b/i, "one it can name");
			assert.match(split, /urgent|soon|right away/i, "a part needed early");
			assert.match(split, /\bkinds?\b/, "parts of different kinds");
			assert.match(b, /tooBig/, "the output's word");
			const sentences = split.split(/(?<=[.;])\s+/);
			assert.ok(
				sentences.some(
					(s) =>
						/review/i.test(s) &&
						/small|narrow/i.test(s) &&
						/\b(not?|never|neither|nor|none)\b|n't/i.test(s),
				),
				`easier review and a smaller scope do not count: ${split}`,
			);
			assert.doesNotMatch(text, /\b\d+ (acceptance )?criteria/i);
			assert.doesNotMatch(text, /one session plainly cannot finish/i);
		});

		test("the planner splits only when the good outweighs the cost, on both occasions; the cost is each session learning the situation again and requirements distorted by retelling; it adjusts the booking first when the content is clearly bigger or smaller than its like [FOX-198 AC4]", async () => {
			const text = await plannerText();
			const split = bullet(text, "Propose splitting only when");
			// Said of both: before (a), or after (b), not within (a).
			const both = split.replace(/\(a\).*?\(b\)/, "");
			assert.match(
				both,
				/outweigh|(worth|more|greater|bigger) (more )?than (the|its|that|this|what)\b[^.]*\bcosts?\b|exceeds?/i,
			);
			const about = bullets(text)
				.filter((l) => /split/i.test(l))
				.join("\n");
			assert.match(about, /\bcosts?\b/i);
			assert.match(
				about,
				/(each|every|another|both|second) session[^.]*(again|anew|from scratch|from zero|over)/i,
				"each session learns the situation again",
			);
			assert.match(
				about,
				/retell|retold|passed on|passing on|handed on|restat/i,
			);
			assert.match(about, /distort|drift|lose|lost|garbl/i);
			assert.ok(
				bullets(text).some(
					(l) =>
						/booking/i.test(l) &&
						/bigger|larger/i.test(l) &&
						/smaller/i.test(l) &&
						/\bfirst\b|before/i.test(l) &&
						/tooBig|too big/i.test(l),
				),
				"adjust the booking first, then look at tooBig",
			);
		});

		test("a started ticket with 15 criteria and a done prerequisite: its session reports a blocker before building only for an unfinished prerequisite, nothing on size or criteria [FOX-198 AC5]", async () => {
			const id = bigTicket("Big ticket");
			await approve(id);
			const text = await promptOf(await create({ prompt: "go", ticket: id }));
			assert.match(text, new RegExp(`ticket FOX-${id}\\b`));
			assertCheck(bullet(text, "Before building,"));
			assert.doesNotMatch(text, /12 acceptance criteria/);
			assert.doesNotMatch(text, /one session plainly cannot finish/i);
		});

		test("an old manager bound to such a ticket, resumed, gets the same check before starting workers [FOX-198 AC5]", async () => {
			// session.create with a ticket starts a ticket session (#30), so an
			// old ticket manager is a manager whose meta names a ticket.
			const id = bigTicket("Old manager");
			const mgr = await create({ prompt: "plan it", manager: true });
			await promptOf(mgr);
			const seen = async () =>
				(
					await ctx.device.request<{ sessions: SessionInfo[] }, "session.list">(
						"session.list",
						{},
					)
				).sessions.find((s) => s.sessionId === mgr);
			await waitFor(async () => !(await seen())?.busy, "manager idle");
			const closed = await ctx.device.command("session.close", {
				sessionId: mgr,
			});
			assert.equal(closed.ok, true, closed.error ?? "");
			await waitFor(async () => !(await seen())?.running, "manager ended");
			const metaPath = join(ctx.paths.stateDir, "sessions", mgr, "meta.json");
			// The runner may still write meta.json for the exit: patch it until
			// the ticket is still there on the next read.
			await waitFor(async () => {
				const meta = JSON.parse(await readFile(metaPath, "utf8"));
				if (meta.ticket === id) return true;
				await writeFile(
					`${metaPath}.tmp`,
					JSON.stringify({ ...meta, ticket: id }),
				);
				await rename(`${metaPath}.tmp`, metaPath);
			}, "the manager's meta names the ticket");
			const sent = await ctx.device.command("session.send", {
				sessionId: mgr,
				text: "go on",
			});
			assert.equal(sent.ok, true, sent.error ?? "");
			const text = await promptOf(mgr, 2);
			assert.match(text, new RegExp(`ticket FOX-${id}\\b`));
			assertCheck(bullet(text, "Before starting workers,"));
			assert.doesNotMatch(text, /12 acceptance criteria/);
		});
	});
}
