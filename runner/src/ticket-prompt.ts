/**
 * The ticket session's prompt (FOX-116): a short skeleton appended to its
 * system prompt, plus one document per phase (start, build, review, hand-in)
 * it loads when it reaches that phase. The texts are md templates in
 * runner/prompts/ticket/ (the runner's own directory, so a ticket on any repo
 * gets them); the runner fills in the ticket's values and writes them as a
 * Claude Code plugin into the session's state dir (`--plugin-dir`), one skill
 * per phase, which the session loads with the Skill tool or, failing that,
 * reads with Read at the path the skeleton names. One more skill, onboarding,
 * is no phase: what a repo needs to work with Quick Brown Fox (FOX-133).
 */

import { readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AgentKind,
	BLOCKER_IMAGE_MAX_COUNT,
	commitPrefix,
	MAX_ARTIFACTS,
	MAX_FOLLOWUPS,
	MAX_MANUAL_STEPS,
	reviewChecked,
	SHOW_EVENTS,
	TICKET_KINDS,
	type TicketKind,
	ticketRef,
	type Weight,
} from "@fox/shared";
import {
	ANSWER_FIRST,
	ART_PLUGIN,
	BIN_REF,
	comeBackSteps,
	MAX_COLD_READS,
	MAX_REFUTED,
	MAX_REVIEW_FIXES,
	PREREQUISITE_CHECK,
	reviewEffort,
	SEVERITY_RULE,
} from "./manager.ts";
import {
	type SubagentStep,
	type SubagentUse,
	subagentModels,
} from "./models.ts";

/** What the ticket session's prompt depends on. */
export interface LeadReview {
	/** The ticket's weight; unknown (a session from before #30) → the prompt says how to choose. */
	weight?: Weight;
	/** Branch the session's worktree started from (what the review diffs against). */
	base?: string;
	/** The ticket's kind (FOX-104): its development flow; absent = feature. */
	kind?: TicketKind;
	/** The repo it works on, by its name on the repo list. */
	repo?: string;
	/** The kind of agent that runs it (which models its subagents get); absent = claude. */
	agent?: AgentKind;
}

/** The plugin's name: its skills are `fox-ticket:<phase>`. */
export const TICKET_PLUGIN = "fox-ticket";

/** The phases, in the order the session reaches them; each is one skill. */
export const PHASES = ["start", "build", "review", "hand-in"] as const;
export type Phase = (typeof PHASES)[number];

const TEMPLATES = fileURLToPath(new URL("../prompts/ticket/", import.meta.url));

/** The doc check of the repo's document rules, as the docs flow names it. */
const DOC_CHECK =
	"the repo's doc check (doc-check: the command this repo's own rules, its AGENTS.md and what that points to, give for checking documents; if they give none, there is none to run)";

/** Done means' last e2e run (FOX-124; every kind but docs since FOX-191): --file, never the full list. */
const FILE_RUN_LAST =
	"an e2e run with --file (this ticket's own e2e files and the related ones) after that last change, passing but for failures that are not yours (see Failures that are not yours; never the full e2e, which the daily full test of main covers); ";

/** The build document's rule on the last e2e run, for every kind but docs; `checked`: the criteria are review-checked, not proven by e2e. */
const e2eBeforeHandIn = (checked: boolean) =>
	`- E2E before handing in: hand in only when, after your last code change, ${BIN_REF} ticket test e2e --file ran this ticket's own e2e files plus the related ones and all of it passed but for failures that are not yours (below)${checked ? "" : ", every criterion's e2e passing"}; if the last run is older than your last code change, run it again.${checked ? "" : " The keep-or-delete step after it (see Keep or delete in fox-ticket:hand-in) is not a code change."} A failure that is yours means a fix, which a review follows as usual. Never run ticket test e2e without --file: the full e2e of main is the daily full test's job (it runs the whole list every day), not this ticket's.`;

/**
 * What a ticket does with a failing test that is not its own (FOX-191): the
 * owner's decision, one text for every kind's build document.
 */
const notYours = (base: string, docs: boolean) =>
	`- Failures that are not yours (${docs ? "unit" : "unit and e2e alike"}): a failing test that proves this ticket's criteria, or that your change broke, must be fixed. For any other failing test, first run it again alone (${docs ? "" : "e2e: ticket test e2e --file with only its file; unit: "}that one file with the repo's own test tool); if it fails again, run it the same way on the base (commit first, git switch --detach ${base}, run it, git switch <your branch>). Passes when rerun alone, or fails on the base too: it is not yours; record it with ticket followup (the test, its error, which of the two), do not fix it here, report no blocker for it, and hand in as usual. Fails on your branch but not on the base: your change broke it.${docs ? "" : " A run on the base replaces the ticket's e2e record, so run your --file e2e on your branch again after it."}`;

/**
 * The simplify step (FOX-206; every kind but docs): once, before the review
 * loop, its edits kept unless they change behaviour or leave the scope.
 */
const simplifyStep = (range: string, bug: boolean) =>
	`- Simplify: once the tests pass on your ${bug ? "fix" : "change"}, and before the first review, run simplify once. Commit your own work first. Then a subagent runs the built-in simplify skill through the Skill tool (args "${range}": the whole branch against its base; reuse, simplification, efficiency, altitude), which applies its fixes itself to this worktree, uncommitted. ${bug ? "For this bug ticket the subagent's prompt also limits simplify to only the code this ticket changed: it leaves the code around it alone, and an edit beyond that code is outside the scope. " : ""}The subagent commits nothing and reports each edit (file, what changed, why). Read the edits: git status and git diff show only simplify's (git status also lists the new files it made, which git diff leaves out). Keep them by default; revert one (git restore, delete a new file) only when it changes behaviour or goes outside this ticket's scope, never because it is small or a matter of taste. Commit the ones you keep as a commit of their own, then run ${BIN_REF} ticket test unit and ${BIN_REF} ticket test e2e --file (your e2e files and the related ones); both must pass before the review loop starts. Note which edits you kept, which you reverted and why, for the review summary.`;

/** What the prompt calls each step a ticket session hands to a subagent. */
const SUBAGENT_STEPS: Record<SubagentUse, string> = {
	"write-tests": "writing the e2e tests in RED",
	"cold-read": "every cold read",
	"run-tests": "running the tests and reading their failures",
	simplify: "the simplify step",
	review: "every review (a conflict fix's code-review too)",
};

/** What a ticket session of this kind hands to subagents, in the order of its flow (unused for art: its skeleton has no such line). */
function subagentSteps(kind: TicketKind): SubagentStep[] {
	const uses: SubagentUse[] =
		kind === "docs"
			? ["cold-read", "run-tests", "review"]
			: kind === "refactor"
				? ["run-tests", "simplify", "review"]
				: ["write-tests", "run-tests", "simplify", "review"];
	return uses.map((use) => ({ use, text: SUBAGENT_STEPS[use] }));
}

/** `{{name}}` in `template` replaced by `vars[name]`; a name with no value is a bug. */
export function fill(template: string, vars: Record<string, string>): string {
	return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
		const v = vars[name];
		if (v === undefined)
			throw new Error(`prompt template: no value for {{${name}}}`);
		return v;
	});
}

/**
 * The lines of a shared template for this kind (FOX-176): one that starts with
 * `[art] ` is for art tickets only, one with `[code] ` for every other kind,
 * one with `[e2e] ` for the kinds whose criteria e2e tests prove (feature and
 * bug: the keep-or-delete step, FOX-285); the mark itself goes.
 */
export function linesFor(template: string, kind: TicketKind): string {
	const marks: Record<string, boolean> = {
		art: kind === "art",
		code: kind !== "art",
		e2e: !reviewChecked({ kind }),
	};
	const MARK = /^\[(art|code|e2e)\] /;
	return template
		.split("\n")
		.filter((l) => marks[MARK.exec(l)?.[1] ?? ""] ?? true)
		.map((l) => l.replace(MARK, ""))
		.join("\n");
}

/**
 * Every template, read once when the runner starts: the texts and the code
 * that fills them come from the same commit, even after a deploy moved the
 * checkout under a runner that has not restarted yet.
 */
const TEMPLATE_TEXT = new Map(
	[
		"skeleton.md",
		"start.md",
		"review.md",
		"review-art.md",
		"hand-in.md",
		"onboarding.md",
		...TICKET_KINDS.flatMap((k) => [`flow/${k}.md`, `build/${k}.md`]),
	].map((path) => [path, readFileSync(join(TEMPLATES, path), "utf8")]),
);

const template = (path: string) => {
	const t = TEMPLATE_TEXT.get(path);
	if (t === undefined) throw new Error(`prompt template: no ${path}`);
	return t;
};

/** The values the templates take, for this ticket. */
function values(
	ticket: number,
	{ weight, base, kind = "feature", repo, agent = "claude" }: LeadReview,
	dir: string,
): Record<string, string> {
	const bin = BIN_REF;
	const b = base ?? "<base>";
	const range = `${b}...HEAD`;
	const docs = kind === "docs";
	const checked = reviewChecked({ kind });
	const e = weight && reviewEffort(weight);
	const steps = subagentSteps(kind);
	const stepTexts = steps.map((s) => s.text);
	return {
		ticket: ticketRef(ticket),
		dir,
		artSkills: join(ART_PLUGIN, "skills"),
		repo: repo ?? "the one your worktree was made from",
		base: b,
		baseNote: base ? "" : " (the branch this worktree was created from)",
		range,
		effort: e
			? `effort ${e} (args "${e} ${range}"; this ticket's weight is ${weight}, so ${e}`
			: `effort ${reviewEffort("light")} for a light ticket, ${reviewEffort("heavy")} for a heavy one (its weight is in ticket show; args "<effort> ${range}"`,
		subagentSteps: `${stepTexts.slice(0, -1).join(", ")}, and ${stepTexts.at(-1)}`,
		subagentModels: subagentModels(agent, steps),
		statusLines: checked
			? [
					`  ${bin} ticket ac ACn --checked --note N | --unchecked   this ${kind} ticket's criteria: criterion ACn is review-checked, the note saying how you confirmed it (--unchecked takes it back)`,
					`  ${bin} ticket status review --subject "one line" --note N   every criterion is review-checked (ticket ac) and ${kind === "art" ? "every pick is final" : "the last review found nothing major"}: hand in this branch (commit everything first) to the owner`,
				].join("\n")
			: `  ${bin} ticket status review --subject "one line" --note N   every criterion's e2e passes and the last review found nothing major: hand in this branch (commit everything first) to the owner`,
		tests: docs
			? `${DOC_CHECK} and ${bin} ticket test unit again`
			: `${bin} ticket test unit and ${bin} ticket test e2e --file (your e2e files and the related ones) again`,
		handIn: docs
			? "check each criterion with ticket ac and hand in"
			: `${checked ? "check each criterion with ticket ac and " : ""}hand in once the --file e2e run after your last code change passed (see E2E before handing in)${checked ? "" : " and the keep-or-delete step is done (see Keep or delete in fox-ticket:hand-in)"}`,
		reviewExtra:
			kind === "refactor"
				? " For this refactor ticket the review subagent's prompt also asks it to check that outside behaviour did not change (what users, callers, the CLI, the API and stored data see); any behaviour change it finds is a major finding."
				: docs
					? " For this docs ticket the review subagent's prompt also asks it to check that the documents agree with the code they describe and follow the repo's rules for documents (AGENTS.md)."
					: "",
		doneFirst: {
			feature:
				"all criteria passing in the latest e2e run and unit tests passing (GREEN); simplify run once, the edits you keep committed, both still passing; ",
			bug: "the bug reproduced by RED and its root cause confirmed; all criteria passing in the latest e2e run and unit tests passing after the minimal fix; simplify run once on the code you changed, the edits you keep committed, both still passing; ",
			refactor:
				"unit and the related e2e (--file) passing after the change; simplify run once, the edits you keep committed, both still passing; ",
			docs: `the cold read passed (at most ${MAX_COLD_READS} rounds); the doc check and unit tests passing; `,
			art: "",
		}[kind],
		lastRun: docs ? "" : FILE_RUN_LAST,
		e2eBeforeHandIn: e2eBeforeHandIn(checked),
		notYours: notYours(b, docs),
		// The keep-or-delete step (FOX-285): only where e2e tests prove the criteria.
		keepDone: checked
			? ""
			: "the keep-or-delete step done, with unit tests passing after it (see Keep or delete); ",
		keepDesc: checked ? "" : " which new e2e tests to keep or delete,",
		keptTests: checked
			? ""
			: "; and the keep-or-delete step's result: each new e2e test you kept with its reason (1, 2 or 3, in words), and each one you deleted (with the unit test that now covers it, if any)",
		noKeepAgain: checked ? "" : ", and no keep-or-delete step again",
		fetchBack: checked
			? ""
			: " However it came back, but for a conflict fix: tests an earlier keep-or-delete step deleted are in this branch's history: before you change code, fetch back the ones you need (see Keep or delete), and go through that step again before handing in.",
		checked: checked ? "every criterion review-checked with ticket ac; " : "",
		simplify: docs ? "" : simplifyStep(range, kind === "bug"),
		simplifySummary: docs
			? ""
			: "what simplify changed (the edits you kept, the ones you reverted and why), ",
		again: comeBackSteps(kind),
		answerFirst: ANSWER_FIRST,
		maxFixes: String(MAX_REVIEW_FIXES),
		maxReviews: String(MAX_REVIEW_FIXES + 1),
		maxColdReads: String(MAX_COLD_READS),
		maxRefuted: String(MAX_REFUTED),
		docCheck: DOC_CHECK,
		prerequisiteCheck: PREREQUISITE_CHECK,
		showEvents: String(SHOW_EVENTS),
		maxFollowups: String(MAX_FOLLOWUPS),
		severityRule: SEVERITY_RULE,
		maxBlockerImages: String(BLOCKER_IMAGE_MAX_COUNT),
		maxArtifacts: String(MAX_ARTIFACTS),
		maxManualSteps: String(MAX_MANUAL_STEPS),
		prefix: commitPrefix({ kind }),
	};
}

/** A ticket session's skeleton and its phase documents, filled in. */
export interface TicketPrompt {
	/** Appended to the session's system prompt (after the language rule). */
	skeleton: string;
	/** Each phase's SKILL.md (frontmatter and rules). */
	phases: Record<Phase, string>;
	/** The onboarding SKILL.md: the same for every ticket. */
	onboarding: string;
}

/**
 * The ticket session's prompt for `ticket`, its phase documents to be
 * written into `dir` (the plugin dir; the skeleton names their paths there).
 */
export function ticketSessionPrompt(
	ticket: number,
	o: LeadReview,
	dir: string,
): TicketPrompt {
	const kind = o.kind ?? "feature";
	const v = values(ticket, o, dir);
	const shared = (path: string) => fill(linesFor(template(path), kind), v);
	const flow = fill(template(`flow/${kind}.md`), v).trimEnd();
	return {
		skeleton: fill(linesFor(template("skeleton.md"), kind), {
			...v,
			flow,
		}).trimEnd(),
		phases: {
			start: shared("start.md"),
			build: fill(template(`build/${kind}.md`), v),
			review: shared(kind === "art" ? "review-art.md" : "review.md"),
			"hand-in": shared("hand-in.md"),
		},
		onboarding: template("onboarding.md"),
	};
}

/**
 * Write the ticket session's plugin into `dir` (replacing what a former
 * start wrote: the weight or base may have changed) and return the skeleton.
 */
export async function writeTicketPlugin(
	dir: string,
	ticket: number,
	o: LeadReview,
): Promise<string> {
	const p = ticketSessionPrompt(ticket, o, dir);
	await rm(dir, { recursive: true, force: true });
	await mkdir(join(dir, ".claude-plugin"), { recursive: true, mode: 0o700 });
	await writeFile(
		join(dir, ".claude-plugin", "plugin.json"),
		`${JSON.stringify({ name: TICKET_PLUGIN, version: "1.0.0", description: `The phases of the ticket session for ${ticketRef(ticket)}.` }, null, 2)}\n`,
	);
	const skills = { ...p.phases, onboarding: p.onboarding };
	for (const [name, text] of Object.entries(skills)) {
		await mkdir(join(dir, "skills", name), { recursive: true });
		await writeFile(join(dir, "skills", name, "SKILL.md"), text);
	}
	return p.skeleton;
}
