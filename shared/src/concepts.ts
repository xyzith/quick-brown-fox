/**
 * Concepts (FOX-138): rough ideas the owner keeps in the hub before any work
 * starts: a title, one markdown text, a list of goals (FOX-215) and
 * reference documents (FOX-272), tied to no repo. Their shape and limits, and the opening messages of the sessions
 * started from one.
 */

/** One thing the concept should reach (FOX-215). */
export interface Goal {
	/** G1, G2…: kept through every edit, never given to another goal. */
	id: string;
	text: string;
	done: boolean;
}

/**
 * A reference document of a concept (FOX-272) as lists and first messages show
 * it: enough to decide whether to read the text.
 */
export interface RefSummary {
	/** R1, R2…: kept through every edit, never given to another ref. */
	id: string;
	title: string;
	/** One sentence: when it is worth reading. */
	when: string;
	/** Goes up with every save; a save based on an older one is refused. */
	rev: number;
}

export interface RefDoc extends RefSummary {
	/** Markdown. */
	text: string;
	/** ISO time of the last save. */
	savedAt: string;
}

/** What an approved ticket keeps of a ref it names: the text as of then. */
export type TicketRef = Pick<RefDoc, "id" | "title" | "when" | "text">;

export interface ConceptSummary {
	id: number;
	title: string;
	/** ISO time of the last save; the list is sorted by it, newest first. */
	updatedAt: string;
	/** Put away by the owner (FOX-203); no save changes it. */
	archived: boolean;
}

export interface Concept extends ConceptSummary {
	/** Markdown. */
	text: string;
	/** In the order added. Their changes are no save: `rev` stays. */
	goals: Goal[];
	/** In the order added, without their texts. Their changes are no save. */
	refs: RefSummary[];
	/** Goes up with every save; a save based on an older one is refused. */
	rev: number;
	/** The session that last recorded it, if one did. */
	session?: string;
}

/** What a save replaced (FOX-235): kept for good, only to be read. */
export interface ConceptVersion {
	rev: number;
	title: string;
	text: string;
	/** ISO time this version was saved, not when it was replaced. */
	savedAt: string;
}

/** A concept and the version of it a session's first message carries. */
export interface ConceptAt {
	id: number;
	rev: number;
}

/**
 * `session.create {concept}`: the concept a discussion is about; `{}` = only
 * an idea yet, the session records the concept itself.
 */
export type ConceptRef = ConceptAt | { id?: undefined };

/** A ticket's one-way link (FOX-215): its concept, and the goals it finishes. */
export interface ConceptLink {
	id: number;
	/** Goal ids ticked once the ticket is done; none = it does a part only. */
	goals: string[];
	/** Ids of the refs its session is to read (FOX-272); absent = none. */
	refs?: string[];
}

/** What a ticket's page shows of its link. */
export type LinkedConcept = Pick<Concept, "id" | "title" | "goals"> & {
	refs: Pick<RefSummary, "id" | "title">[];
};

/** What `concept goal` and the page's goal list do to one goal. */
export type GoalChange =
	| { action: "add"; text: string }
	| { action: "edit"; goal: string; text: string }
	| { action: "delete" | "check" | "uncheck"; goal: string };

export const MAX_CONCEPT_TITLE = 200;
/**
 * A discussion's first message (at most 100,000 characters) carries it all,
 * the goals and the list of refs too.
 */
export const MAX_CONCEPT_TEXT = 80_000;
export const MAX_GOALS = 50;
export const MAX_GOAL_TEXT = 200;
export const MAX_REFS = 50;
export const MAX_REF_TITLE = 100;
export const MAX_REF_WHEN = 200;
export const MAX_REF_TEXT = 80_000;
/** What to do this time, in a planner's first message (FOX-235). */
export const MAX_PLAN_FOCUS = 4000;

/** Why a session opened from no concept cannot record one. */
export const NOT_CONCEPT_SESSION =
	"only a session opened in the Concepts tab can record a concept";

/** Why a planner cannot name goals. */
export const NOT_CONCEPT_PLANNER =
	"only a planner started from a concept can name its goals and refs";

/** A save of a version that is no longer the newest. */
export const CONCEPT_STALE = "This concept was already updated elsewhere";

/** The same for one ref. */
export const REF_STALE = "This ref was already updated elsewhere";

/** Why a session cannot delete a ref, whichever it is. */
export const REF_DELETE_OWNER_ONLY =
	"only the owner deletes a ref, on the concept's page: tell them which one and why";

/** Why a title and text cannot be saved, if so. */
export function badConcept(c: {
	title?: unknown;
	text?: unknown;
}): string | undefined {
	if (typeof c.title !== "string" || !c.title.trim())
		return "The concept needs a title";
	if (c.title.length > MAX_CONCEPT_TITLE)
		return `The title is over ${MAX_CONCEPT_TITLE} characters`;
	if (typeof c.text !== "string" || !c.text.trim())
		return "The concept has no text";
	if (c.text.length > MAX_CONCEPT_TEXT)
		return `The text is over ${MAX_CONCEPT_TEXT} characters`;
	return undefined;
}

/** Why `text` cannot be a goal's, if so. */
export function badGoalText(text: unknown): string | undefined {
	if (typeof text !== "string" || !text.trim()) return "The goal has no text";
	if (/[\r\n]/.test(text.trim())) return "A goal is one line of text";
	if (text.trim().length > MAX_GOAL_TEXT)
		return `The goal is over ${MAX_GOAL_TEXT} characters`;
	return undefined;
}

/** Why these cannot be a ref's title, "when to read" and text, if so. */
export function badRef(c: {
	title?: unknown;
	when?: unknown;
	text?: unknown;
}): string | undefined {
	return (
		badLine(c.title, "title", MAX_REF_TITLE) ??
		badLine(c.when, '"when to read" sentence', MAX_REF_WHEN) ??
		(typeof c.text !== "string" || !c.text.trim()
			? "The ref has no text"
			: c.text.length > MAX_REF_TEXT
				? `The ref's text is over ${MAX_REF_TEXT} characters`
				: undefined)
	);
}

function badLine(v: unknown, what: string, max: number): string | undefined {
	if (typeof v !== "string" || !v.trim()) return `The ref needs a ${what}`;
	if (/[\r\n]/.test(v.trim())) return `A ref's ${what} is one line`;
	if (v.trim().length > max)
		return `The ref's ${what} is over ${max} characters`;
	return undefined;
}

/** One ref on one line, for a session to decide whether to read it. */
export const refLine = (r: Pick<RefSummary, "id" | "title" | "when">) =>
	`${r.id} ${r.title} (when to read: ${r.when})`;

type ConceptContent = Pick<Concept, "title" | "text" | "goals" | "refs">;

/** `c` in full, its refs listed without their texts, between two lines its own text cannot contain. */
function fenced(c: ConceptContent, mark: string): string[] {
	const then = [
		...(c.goals.length ? ["its goals ([x] = done)"] : []),
		...(c.refs.length
			? ["its refs (reference documents, not their texts)"]
			: []),
	].join(" and ");
	return [
		`Title: ${c.title}`,
		`Its full text${then && `, then ${then},`} is between the two lines marked ${mark}:`,
		`==== concept ${mark} begin ====`,
		c.text,
		...(c.goals.length
			? [
					"",
					"Goals:",
					...c.goals.map((g) => `${g.id} [${g.done ? "x" : " "}] ${g.text}`),
				]
			: []),
		...(c.refs.length ? ["", "Refs:", ...c.refs.map(refLine)] : []),
		`==== concept ${mark} end ====`,
	];
}

/** What fences a text in a prompt: new each time, so the text cannot contain it. */
export const freshMark = () => crypto.randomUUID().slice(0, 8);

/**
 * First message of a discussion about `c`. How the session records changes is
 * in its system prompt (conceptRules, runner/src/manager.ts).
 */
export function discussConceptPrompt(
	c: ConceptContent,
	message: string,
	mark = freshMark(),
): string {
	return [
		`Let's discuss my concept "${c.title}" and improve it as we talk.`,
		"",
		...fenced(c, mark),
		"",
		message,
	].join("\n");
}

/** First message of a discussion that starts from an idea only. */
export function discussIdeaPrompt(idea: string): string {
	// The idea first: a chat's title is the start of its first message.
	return [
		`My idea: ${idea}`,
		"",
		"It is not a concept yet. Record a first version of it as a concept, with its goals, then discuss it with me.",
	].join("\n");
}

/**
 * First message to a planner that turns `c` into ticket drafts. `focus`: what
 * the owner wants to do this time (FOX-235); "" = not said.
 */
export function planConceptPrompt(
	c: ConceptContent,
	focus = "",
	newRepo = false,
	mark = freshMark(),
): string {
	return [
		`Plan the work for my concept "${c.title}" in this repo.`,
		"",
		...fenced(c, mark),
		"",
		...(focus.trim() ? ["What I want to do this time:", focus.trim(), ""] : []),
		"It is a rough concept, not a spec: discuss with me what to build first and what stays out. Plan only the stage I want now, not the whole concept.",
		...(newRepo ? [NEW_REPO_LINE] : []),
	].join("\n");
}

/**
 * The one more sentence a planner in a repo made by 「New repo…」 gets
 * (FOX-182): the repo has only its README, so onboarding comes first.
 */
export const NEW_REPO_LINE =
	"This is a new repo (only a README.md): first plan its onboarding ticket, following Quick Brown Fox's onboarding rules (.fox/test-unit, .fox/test-e2e, AGENTS.md), before the concept's own work.";
