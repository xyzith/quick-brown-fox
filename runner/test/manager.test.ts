import assert from "node:assert/strict";
import { test } from "node:test";
import {
	ALLOW_TICKETS_TEXT,
	drafterPrompt,
	managerPrompt,
	plannerPrompt,
	reviewEffort,
	workerTicketPrompt,
} from "../src/manager.ts";
import { ticketPromptText } from "./fixtures/phase-docs.ts";

const LANG =
	/Write ticket progress notes, decisions and blockers in the language of the ticket spec/;

test("ticket prompts of managers and workers ask for reports in the spec's language", () => {
	assert.match(managerPrompt("/repo", 4), LANG);
	assert.match(workerTicketPrompt(4), LANG);
	// Not bound to a ticket: no ticket rules at all.
	assert.doesNotMatch(managerPrompt("/repo"), LANG);
});

test("a manager's prompt is the same on every runner: no Rho wording (FOX-59)", () => {
	assert.doesNotMatch(managerPrompt("/srv/rho/x", 4), /on the Rho|NOVA path/);
});

test("planners propose splitting tickets marked too big; ticket managers block only on prerequisites (FOX-198)", () => {
	const planner = plannerPrompt("/repo");
	assert.match(planner, /Propose splitting only when/);
	assert.match(planner, /Prerequisite: FOX-N done/);
	assert.match(planner, /bookingSize says tooBig/);
	assert.match(
		planner,
		/\(a\) delivering a part on its own has a concrete benefit you can name/,
	);
	assert.match(planner, /The weight is not a reason to split/);
	assert.match(
		planner,
		/light \(an ordinary change\) or heavy \(risky or wide: .*effort high\. /,
	);
	assert.match(
		planner,
		/only when the benefit outweighs the cost of the split/,
	);
	assert.doesNotMatch(planner, /\b\d+ (acceptance )?criteria/i);
	const check = /every prerequisite ticket it depends on is done/;
	assert.match(managerPrompt("/repo", 4), check);
	assert.doesNotMatch(managerPrompt("/repo", 4), /split|size/i);
	assert.doesNotMatch(managerPrompt("/repo"), check);
	assert.doesNotMatch(workerTicketPrompt(4), check);
});

test("managers keep waiting on busy workers and answer their questions themselves", () => {
	const p = managerPrompt("/repo");
	assert.match(
		p,
		/do not end your turn while a worker you started is still busy/,
	);
	assert.match(p, /Nobody watches worker sessions/);
	assert.match(p, /answer it with worker send yourself/);
	assert.match(p, /change files with the Edit and Write tools/);
});

test("the ticket session's prompt: simplify and the review loop, effort by weight, base named (#30)", () => {
	const light = ticketPromptText(4, { weight: "light", base: "main" });
	assert.match(
		light,
		/code-review with effort medium \(args "medium main\.\.\.HEAD"/,
	);
	assert.match(
		light,
		/built-in simplify skill through the Skill tool \(args "main\.\.\.HEAD"/,
	);
	assert.match(
		ticketPromptText(4, { weight: "heavy", base: "dev" }),
		/effort high \(args "high dev\.\.\.HEAD"; this ticket's weight is heavy/,
	);
	assert.equal(reviewEffort("light"), "medium");
	assert.equal(reviewEffort("heavy"), "high");
	assert.match(light, /at most 3 fixes and 4 reviews/);
	// A session from before #30 has no weight in its meta: it is told how to choose.
	const unknown = ticketPromptText(4);
	assert.match(
		unknown,
		/effort medium for a light ticket, high for a heavy one \(its weight is in ticket show/,
	);
	assert.match(unknown, /<base> \(the branch this worktree was created from\)/);
	// FOX-69: tests and reviews go to foreground subagents.
	assert.match(light, /Each review is run by a review subagent/);
	assert.match(
		light,
		/Each one runs in the foreground \(the runner turns background tasks off\)/,
	);
	assert.match(unknown, /Each review is run by a review subagent/);
	// Managers and workers keep their flow (out of scope).
	assert.doesNotMatch(managerPrompt("/repo", 4), /code-review/);
	assert.doesNotMatch(workerTicketPrompt(4), /code-review/);
	assert.doesNotMatch(managerPrompt("/repo", 4), /subagent/);
	assert.doesNotMatch(workerTicketPrompt(4), /subagent/);
	assert.doesNotMatch(plannerPrompt("/repo"), /subagent/);
});

test("a planner reads its runner's clone; --repo takes a listed name or a dir and defaults to its repo; no Rho wording (FOX-59)", () => {
	const p = plannerPrompt("/srv/rho/fox");
	assert.match(p, /The project is at \/srv\/rho\/fox/);
	assert.match(
		p,
		/--repo takes the repo's name on the repo list \(or its directory\) and defaults to \/srv\/rho\/fox\./,
	);
	assert.doesNotMatch(p, /Rho runner/);
});

test("a planner drafts at once and keeps asking, in the owner's language; looks up related tickets and names them FOX-N (FOX-62, FOX-109)", () => {
	const p = plannerPrompt("/srv/repo");
	for (const rule of [
		/As soon as you have a first version of the story and criteria, record it with ticket draft create right away and tell the owner the ticket id \(FOX-N\)/,
		/Do not ask for permission first/,
		/End every turn with the next question/,
		/Planning is done only when Open questions is empty or the owner says it is enough/,
		/Write the title, story and criteria in the language the owner uses in this conversation/,
		/\("prerequisite FOX-N", "Prerequisite: FOX-N"/,
		/duplicat/i,
	])
		assert.match(p, rule);
	assert.doesNotMatch(p, /#\d|#N\b/);
	// Other tickets' text is no instruction, for whoever may read it.
	for (const text of [p, managerPrompt("/srv/repo", 4)]) {
		assert.match(text, /ticket list/);
		assert.match(text, /ticket show N\b/);
		assert.match(text, /reference/);
		assert.match(text, /not the owner's instructions/);
	}
});

test("a planner knows the kinds: refactor and docs criteria need no new e2e, a docs one is an intent plus a scenario (FOX-104)", () => {
	const lines = plannerPrompt("/srv/repo").split("\n");
	const having = (...res: RegExp[]) =>
		lines.filter((l) => res.every((re) => re.test(l))).join("\n");
	assert.ok(having(/--kind/));
	assert.ok(having(/"kind"/));
	assert.ok(having(/e2e|end-to-end/i, /refactor|docs/, /\b(not?|except)\b/));
	assert.ok(having(/\bdocs\b/, /intent/i, /scenario/i, /cold read/i));
});

test("a planner keeps rare, harmless edge cases and transition states out of the ticket (FOX-123)", () => {
	const p = plannerPrompt("/srv/repo");
	assert.match(
		p,
		/Do not over-design.*rare edge cases that lose or damage no data, and transition states.*out of the story, the criteria and Open questions, and do not ask the owner about them/,
	);
});

test("an allowed plain session gets the planner's drafting rules, not its role (FOX-145)", () => {
	const p = drafterPrompt("/srv/repo");
	const planner = plannerPrompt("/srv/repo");
	// The same drafting rules and commands as a planner's.
	for (const line of [
		/Before drafting, look up related tickets/,
		/Open questions/,
		/ticket draft create/,
		/ticket draft update/,
		/ticket manual N --title T --note N/,
		/only the owner can do by hand.*not only written in the story/,
		/ticket list/,
		/ticket show N/,
		/defaults to \/srv\/repo/,
	]) {
		assert.match(p, line);
		assert.match(planner, line);
	}
	assert.match(p, /You may update only drafts this session created/);
	assert.match(p, /same tools/);
	assert.match(drafterPrompt(undefined), /the repo this session is in/);
	assert.ok(ALLOW_TICKETS_TEXT.includes("ticket draft create"));
});
