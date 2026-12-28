/**
 * FOX-206: simplify as a step of its own, run once after the work's tests pass
 * and before the review loop, its edits kept by default; the review loop runs
 * code-review only. Seen from what a ticket session gets: its prompt (skeleton
 * and phase documents) by kind, and the briefs that send a ticket back. The
 * new rules are matched by concept, the rules that stay by their sentences.
 * A module of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { ticketCall } from "../../src/worker-cli.ts";
import { acceptKit, type MainCtx } from "../fixtures/e2e-main.ts";
import { phaseDocsOf, ticketPromptOf } from "../fixtures/phase-docs.ts";
import {
	KINDS,
	type Kind,
	kindDraft,
	startKindTicket,
} from "../fixtures/ticket-kind.ts";
import { gitRepo, waitFor } from "../fixtures/util.ts";

/** What a started ticket's session got. */
interface Got {
	/** Skeleton and every phase document. */
	prompt: string;
	/** One phase document's text. */
	phase(name: string): string;
	base: string;
}

/** `text` without its mentions that simplify is not run ("no simplify", "simplify is not run"). */
const withoutNegated = (text: string) =>
	text
		.replace(
			/\b(?:no|not|never|without|neither|nor|skip\w*)\b[^.;:()]{0,60}?\bsimplify\b/gi,
			"",
		)
		.replace(/\bsimplify\b[^.;:()]{0,20}\b(?:not|never|skipped)\b/gi, "");

/** Whether `text` asks for simplify: it names it other than to say it is not run. */
const asksSimplify = (text: string) => /simplify/i.test(withoutNegated(text));

const lines = (text: string, ...res: RegExp[]) =>
	text.split("\n").filter((l) => res.every((r) => r.test(l)));

const sentences = (text: string) => text.split(/(?<=\.)\s+|\n/);

/** The flow's steps, in order: each without its parenthesis and what follows the last one. */
function flowSteps(prompt: string): string[] {
	const [flow] = lines(prompt, /^- Development flow/);
	assert.ok(flow, "the prompt has the development flow");
	return flow
		.slice(flow.indexOf("in this order:") + "in this order:".length)
		.split("→")
		.map((s) =>
			s
				.trim()
				.replace(/^\(/, "")
				.split(/\(|\. /)[0]
				.trim(),
		);
}

/** Asserts the steps matching `res` are in the flow in that order (first match of each). */
function assertOrder(prompt: string, ...res: RegExp[]) {
	const steps = flowSteps(prompt);
	const at = res.map((r) => steps.findIndex((s) => r.test(s)));
	res.forEach((r, i) => {
		assert.ok(at[i] >= 0, `the flow has a step ${r}: ${steps.join(" → ")}`);
		if (i > 0)
			assert.ok(at[i] > at[i - 1], `${r} after ${res[i - 1]}: ${steps}`);
	});
}

const SIMPLIFY = /\bsimplify\b/i;
const REVIEW = /^review\b/i;
const HAND_IN = /^hand in\b/i;

/** The rules on the simplify step: rule lines naming it, not the flow or the review loop's own rules. */
const simplifyRules = (prompt: string) =>
	lines(prompt, /^- /, SIMPLIFY)
		.filter(
			(l) =>
				!/^- (?:Development flow|Subagents|Review\b|The review loop|A major finding|Stop|Done means|If the ticket comes back|fox-ticket:)/.test(
					l,
				),
		)
		.join("\n");

/** What every ticket that runs simplify is told of the step itself. */
function assertStepRules(prompt: string) {
	assert.equal(
		flowSteps(prompt).filter((s) => SIMPLIFY.test(s)).length,
		1,
		"simplify is in the flow once",
	);
	const rules = simplifyRules(prompt);
	assert.ok(rules, "a rule on the simplify step");
	assert.match(rules, /\bonce\b|\bone\b/i, "run once");
	assert.match(rules, /subagent/i, "by a subagent");
	assert.match(rules, /commit/i, "own work and kept edits committed");
	assert.match(rules, /\bunit\b/i, "unit after it");
	assert.match(rules, /e2e/i, "the related e2e after it");
	assert.match(rules, /--file/, "the related e2e only");
	assert.match(rules, /pass|green/i, "both must pass");
	assert.match(rules, /review/i, "before the review loop");
}

/** The sentences on the review rules that stay word for word (fix limit 3). */
const KEPT = [
	// What is major.
	"A major finding is a problem that can really happen in actual use and, when it does, has a real effect (a wrong result, a broken feature, lost data, a security hole, a criterion not met, a CLAUDE.md / AGENTS.md rule broken in a way that matters).",
	"A finding that would almost never happen in actual use, or does no real harm if it does, is not major, even a real bug: do not fix it (no patches for it); list it in the review summary with why.",
	"A bug code-review reports counts as real unless you check it against the code and can show it is not (the summary says why).",
	// The limit.
	"Major findings and fewer than 3 fixes so far → one fix: fix every major finding of that review",
	"So at most 3 fixes and 4 reviews, and every fix is followed by a review.",
	"if the review after fix 3 (review 4) still has major findings, do not fix them and do not hand in",
	// The blocker.
	"Report ticket blocker (--where review) whose need lists every remaining major finding under one of two kinds: (a) the requirement cannot be met or contradicts itself: which criterion (AC id) or part of the story, and why it cannot be done; (b) a plain mistake that can still be fixed: where, what is wrong, how you would fix it. Then stop and wait for the owner. Stop even when every remaining finding is (b): no extra fix.",
	"stop fixing at once: report ticket blocker (--where review) in the same two-kind format ((a) and (b) above) and stop",
];

export function register(ctx: MainCtx) {
	const { listed, quietNova, startPlanner, tickets } = ctx;

	describe("simplify once before the review loop (FOX-206)", () => {
		before(quietNova);
		const got = {} as Record<Kind, Got>;
		const opened: string[] = [];

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			const repo = gitRepo(listed(join(ctx.tmp, "step-prompt-repo")));
			const planner = await startPlanner(repo);
			opened.push(planner.sessionId);
			for (const kind of KINDS) {
				const d = await kindDraft(planner.env, {
					title: `Simplify in a ${kind}`,
					criteria: ["Given one, When two, Then three"],
					kind,
				});
				assert.equal(d.code, 0, d.stderr);
				const id = d.id as number;
				const s = await startKindTicket(ctx, repo, id);
				opened.push(s.sessionId);
				// Cancelled at once: the next start has room.
				tickets.setStatusByUser(id, "cancelled");
				const prompt = ticketPromptOf(s.init.argv);
				const { skills } = phaseDocsOf(s.init.argv, "");
				got[kind] = {
					prompt,
					base: s.base,
					phase: (name) => {
						const doc = skills.find((k) => k.name === name);
						assert.ok(doc, `${kind}: a ${name} document`);
						return doc.text;
					},
				};
			}
		});
		after(async () => {
			for (const sessionId of opened.reverse())
				await ctx.device.command("session.close", { sessionId });
		});

		test("a feature ticket's flow is RED → GREEN → simplify → review → hand in: simplify runs once over the whole branch, then unit and the related e2e pass before the first review; no refactor pass [FOX-206 AC1]", () => {
			const { prompt, base } = got.feature;
			assertOrder(prompt, /^RED\b/, /^GREEN\b/, SIMPLIFY, REVIEW, HAND_IN);
			assertStepRules(prompt);
			const rules = simplifyRules(prompt);
			assert.ok(
				/whole branch|entire branch/i.test(rules) ||
					rules.includes(`${base}...HEAD`),
				"over the whole branch against its base",
			);
			// The refactor pass is gone, from the flow and from the rules.
			assert.ok(
				!flowSteps(prompt).some((s) => /refactor/i.test(s)),
				"no refactor step",
			);
			assert.doesNotMatch(prompt, /^- Refactor\b/m);
			assert.doesNotMatch(
				prompt.replace(/\b(?:no|not a|without a) refactor pass/gi, ""),
				/refactor pass/i,
			);
			// What Done means names simplify too.
			const [done] = lines(prompt, /^- Done means/);
			assert.ok(asksSimplify(done), "Done means has the simplify step");
		});

		for (const kind of ["feature", "bug", "refactor"] as const)
			test(`a ${kind} ticket's rules: simplify's edits are kept by default, reverted only when they change behaviour or leave the ticket's scope; the review summary lists what was kept, what was reverted and why [FOX-206 AC2]`, () => {
				const { prompt } = got[kind];
				const rules = simplifyRules(prompt);
				assert.ok(rules, "a rule on the simplify step");
				assert.match(rules, /\b(?:keep|kept|adopt|accept|take|stay)/i);
				assert.match(rules, /default|unless|except/i, "kept by default");
				const [revert] = lines(
					rules,
					/revert|undo|restore|drop/i,
					/behaviou?r/i,
					/scope/i,
				);
				assert.ok(revert, "reverted for behaviour or scope");
				assert.match(revert, /only|unless|except/i, "and only for those");
				assert.ok(
					lines(
						prompt,
						/summary/i,
						SIMPLIFY,
						/\b(?:keep|kept|adopted|accepted|stayed)\b/i,
						/revert|undid|undone|dropped/i,
						/\bwhy\b|reason/i,
					).length > 0,
					"the review summary: kept, reverted, why",
				);
			});

		for (const kind of KINDS)
			test(`a ${kind} ticket's review loop: each review runs code-review only, no simplify edits to revert before the hand-in; what is major, 3 fixes / 4 reviews and the blocker's format are as before [FOX-206 AC3]`, () => {
				const { prompt } = got[kind];
				const review = got[kind].phase("review");
				// One review is code-review, and nothing else.
				assert.ok(
					sentences(review).some(
						(s) =>
							/code-review/.test(s) &&
							(/code-review(?: \w+)? (?:only|alone)|\b(?:only|just) (?:runs? )?(?:the )?(?:built-in )?code-review/i.test(
								s,
							) ||
								(SIMPLIFY.test(s) && !asksSimplify(s))),
					),
					"says a review runs code-review only",
				);
				assert.doesNotMatch(
					review,
					/two built-in skills|both skills|code-review(?: once)?(?: and| \+|,) simplify|simplify \(args/i,
				);
				// Its fix loop and its stops leave no simplify edits to handle.
				for (const rule of lines(
					review,
					/^- (?:The review loop|A major finding|Stop)/,
				))
					assert.ok(!asksSimplify(rule), `no simplify in: ${rule}`);
				assert.doesNotMatch(
					prompt,
					/revert simplify's edits(?: from that review|, check| and hand in)/i,
				);
				// As before.
				for (const s of KEPT) assert.ok(review.includes(s), `kept: ${s}`);
			});

		test("a bug ticket's flow is minimal fix → simplify → review: simplify only on the code this fix changed; the fix stays the smallest change that removes the root cause [FOX-206 AC4]", () => {
			const { prompt } = got.bug;
			assertOrder(prompt, /^RED\b/, /^fix\b/i, SIMPLIFY, REVIEW, HAND_IN);
			assertStepRules(prompt);
			assert.match(
				simplifyRules(prompt),
				/(?:\bonly\b|limit\w* to|restrict\w* to|nothing (?:but|beyond|outside)|not (?:beyond|outside))[^.;]{0,60}\b(?:code|lines|files|diff|what (?:the|this|your|you))\b[^.;]{0,60}\b(?:changed|touched|touches|changes?)\b|\b(?:changed|touched|touches|changes)\b[^.;]{0,30}\b(?:only|nothing else|no other)\b/i,
				"limited to the code this ticket changed",
			);
			const build = got.bug.phase("build");
			assert.match(build, /make the minimal fix/);
			assert.ok(
				build.includes("the smallest change that removes that root cause"),
				"the fix itself is as small as before",
			);
		});

		test("a refactor ticket's flow is change → unit and related e2e passing → simplify → review, which still checks outside behaviour [FOX-206 AC5]", () => {
			const { prompt } = got.refactor;
			assertOrder(
				prompt,
				/change/i,
				/unit.*e2e|e2e.*unit/i,
				SIMPLIFY,
				REVIEW,
				HAND_IN,
			);
			assertStepRules(prompt);
			assert.match(
				got.refactor.phase("review"),
				/check that outside behaviour did not change/,
			);
		});

		test("a docs ticket's flow has no simplify: not a step, not in its build, review or hand-in rules [FOX-206 AC5]", () => {
			const { prompt } = got.docs;
			assertOrder(prompt, /cold read/i, REVIEW, HAND_IN);
			assert.ok(!flowSteps(prompt).some((s) => SIMPLIFY.test(s)), "no step");
			const [flow] = lines(prompt, /^- Development flow/);
			assert.ok(!asksSimplify(flow), "the flow does not ask for it");
			for (const name of ["build", "hand-in"])
				assert.ok(!asksSimplify(got.docs.phase(name)), `${name}: no simplify`);
			assert.doesNotMatch(
				got.docs.phase("review"),
				/simplify \(args|code-review(?: once)?(?: and| \+|,) simplify/i,
			);
		});
	});

	describe("a ticket that comes back: when simplify runs again (FOX-206)", () => {
		before(quietNova);
		let repo: string;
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
		const opened: { id: number; sid: string }[] = [];
		const start = async (title: string) => {
			const t = await startTicket(title);
			opened.push(t);
			return t;
		};
		/** The rules' sentences on a ticket that came back, matching `re`. */
		const backRule = (prompt: string, re: RegExp) => {
			const s = lines(prompt, /comes? back to you/i)
				.flatMap(sentences)
				.filter((x) => re.test(x));
			assert.ok(s.length > 0, `a come-back rule ${re}`);
			return s.join(" ");
		};

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = listed(join(ctx.tmp, "come-back-repo"));
			await mkdir(repo, { recursive: true });
			git(repo, "init", "-q", "-b", "main");
			git(repo, "config", "user.name", "t");
			git(repo, "config", "user.email", "t@example.invalid");
			await writeFile(join(repo, "feature.txt"), "base\n");
			git(repo, "add", ".");
			git(repo, "commit", "-qm", "init");
		});
		after(async () => {
			for (const { id, sid } of opened) {
				await ctx.device.command("session.close", { sessionId: sid });
				if (!["done", "cancelled"].includes(tickets.get(id)?.status ?? ""))
					tickets.setStatusByUser(id, "cancelled");
			}
		});

		test("a feature ticket sent back after its hand-in: the brief and the rules ask for simplify again, then the review loop [FOX-206 AC6]", async () => {
			const t = await start("Sent back");
			await commit(t.wtPath, "work.txt", "work");
			await ticketCall(sock(), t.token, "status", { status: "review" });
			await sendBack(t.id, t.sid);
			const brief = await backBrief(t.sid, 1);
			const [flow] = lines(brief, /[Bb]efore handing in again/);
			assert.ok(flow, "the brief says what to do before handing in again");
			const rule = backRule(await lastSystemPrompt(t.sid), /other come-back/i);
			for (const text of [flow, rule]) {
				assert.ok(asksSimplify(text), `asks for simplify: ${text}`);
				assert.match(text, /simplify\b.*review loop/i, "before the loop");
				assert.doesNotMatch(text, /refactor pass/i);
			}
			await idle(t.sid);
		});

		test("the owner's answer to a review blocker: the brief and the rules go on with the review loop, without simplify [FOX-206 AC6]", async () => {
			const t = await start("Review blocker answered");
			await commit(t.wtPath, "answered.txt", "work");
			await ticketCall(sock(), t.token, "blocker", {
				where: "review",
				need: "(a) AC1 cannot be met",
			});
			assert.equal(tickets.get(t.id)?.status, "blocked");
			await sendBack(t.id, t.sid);
			const brief = await backBrief(t.sid, 1);
			assert.match(brief, /stopped in review/);
			assert.match(brief, /go on with the review loop/);
			assert.ok(!asksSimplify(brief), `the brief: ${brief}`);
			const prompt = await lastSystemPrompt(t.sid);
			assert.ok(!asksSimplify(backRule(prompt, /stopped in review/i)));
			const answered = lines(prompt, /^- Stop at the limit/)
				.flatMap(sentences)
				.filter((s) => /owner answers/i.test(s));
			assert.ok(answered.length > 0, "the review rules say what follows");
			assert.ok(!asksSimplify(answered.join(" ")));
			await idle(t.sid);
		});

		test("a conflict fix: the brief and the rules ask for neither simplify nor the old refactor pass, only the one code-review [FOX-206 AC6]", async () => {
			const t = await start("Conflict fix");
			await commit(t.wtPath, "feature.txt", "ticket side");
			await ticketCall(sock(), t.token, "status", { status: "review" });
			await commit(repo, "feature.txt", "main side");
			const acc = await ctx.device.command("ticket.accept", { ticket: t.id });
			assert.equal(acc.ok, true, acc.error ?? "");
			assert.match(await acceptFailed(t.id), /conflicted/);
			await sendBack(t.id, t.sid);
			const brief = await backBrief(t.sid, 1);
			assert.match(brief, /conflict fix only/);
			assert.match(brief, /code-review once/);
			const rule = backRule(await lastSystemPrompt(t.sid), /conflict fix/i);
			for (const text of [brief, rule]) {
				assert.ok(!asksSimplify(text), `no simplify: ${text}`);
				assert.doesNotMatch(text, /refactor pass/i);
				assert.match(text, /no review loop|without (?:a|the) review loop/i);
			}
			await idle(t.sid);
		});
	});
}
