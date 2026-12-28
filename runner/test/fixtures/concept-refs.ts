/**
 * A concept's reference documents, "refs" (FOX-272), as their e2e tests drive
 * them: every name the tests rely on (labels, selectors, CLI words, JSON
 * fields, wording of the rules) is here and nowhere else. On top of
 * `concepts.ts`, `concept-goals.ts` and `concept-stages.ts`.
 *
 * The page: a concept's detail has a list labelled 「Refs」, one item per ref
 * with its id, title and when to read it, and the buttons 「Edit R1」 and
 * 「Delete R1」 (then 「Confirm delete」). Pressing the title opens the ref in
 * its item: the rendered text (`.md`) and a line 「Earlier versions」 that
 * opens a list named like it, one item per version, newest first, each opened
 * by its control. 「New ref」 shows the boxes 「Ref title」, 「When to read」 and
 * 「Ref text」 with 「Add ref」; Edit shows the same boxes with 「Save ref」.
 *
 * The CLI, in a discussion or a concept's planner: `concept ref show R1`
 * prints `{id, title, when, text}`; `concept ref add --title T --when W
 * --text -`; `concept ref edit R1 [--title T] [--when W] [--text -]`;
 * `--concept ID` names another concept than the session's. `ticket draft
 * create|update --ref R1` (repeatable) in a concept's planner. In a ticket's
 * session `ticket ref R1` prints the same JSON as `concept ref show`.
 */
import assert from "node:assert/strict";
import type { Page } from "playwright";
import { cliDraft, cliDraftGoals, cliOk, GOAL_REPO } from "./concept-goals.ts";
import {
	missingRules,
	PRESSABLE,
	type Version,
	versionsAre,
} from "./concept-stages.ts";
import {
	CONCEPT_STEP,
	type ConceptDoc,
	type ConceptRow,
	conceptAdd,
	conceptPress,
	conceptsTab,
	discussConcept,
	openConcept,
	planConcept,
} from "./concepts.ts";
import { type RepoWorld, repoStatus } from "./repo-world.ts";
import { button, openTicket, ticketDetail } from "./tickets-ui.ts";
import { type RunResult, runnerCli, waitFor } from "./util.ts";

const NAMES = {
	list: "Refs",
	new: "New ref",
	add: "Add ref",
	save: "Save ref",
	edit: (id: string) => `Edit ${id}`,
	delete: (id: string) => `Delete ${id}`,
	confirmDelete: "Confirm delete",
	title: "Ref title",
	when: "When to read",
	text: "Ref text",
};
const CLI = {
	show: ["concept", "ref", "show"],
	add: ["concept", "ref", "add"],
	edit: ["concept", "ref", "edit"],
	delete: ["concept", "ref", "delete"],
	/** In a ticket's session. */
	ticketShow: ["ticket", "ref"],
};

const seen = { visible: true } as const;

/** What a ref says; `text` is markdown. */
export interface RefContent {
	title: string;
	when: string;
	text: string;
}
/** A ref as the CLI prints it. */
export interface RefDoc extends RefContent {
	id: string;
}

/** `v` (`version()` of concept-stages.ts) as a ref to be read `when`. */
export const refOf = (v: Version, when: string): RefContent => ({
	title: v.title,
	when,
	text: v.text,
});

// The page

const refRows = (page: Page) =>
	conceptsTab(page).locator(`ul[aria-label="${NAMES.list}"] > li`);
const refRow = (page: Page, id: string) =>
	refRows(page).filter({ hasText: new RegExp(`${id}(?!\\d)`) });

/** The open concept lists exactly `refs`, in order. */
export async function refsAre(page: Page, refs: Omit<RefDoc, "text">[]) {
	let shown: string[] = [];
	await waitFor(
		async () => {
			shown = await refRows(page).allTextContents();
			return (
				shown.length === refs.length &&
				refs.every((r, i) =>
					[r.id, r.title, r.when].every((part) => shown[i].includes(part)),
				)
			);
		},
		`the refs ${refs.map((r) => r.id).join(", ") || "none"}`,
		CONCEPT_STEP,
	).catch((e: Error) => {
		throw new Error(`${e.message}; the page shows ${JSON.stringify(shown)}`);
	});
}

const refBox = (page: Page, label: string) =>
	conceptsTab(page).getByLabel(label).filter(seen);
/** The open form's 「Ref text」. */
export const refTextBox = (page: Page) => refBox(page, NAMES.text);

/** Fills the open form's boxes and presses `send`. */
async function pressRef(page: Page, r: RefContent, send: string) {
	for (const [label, value] of [
		[NAMES.title, r.title],
		[NAMES.when, r.when],
		[NAMES.text, r.text],
	])
		await refBox(page, label).fill(value, { timeout: CONCEPT_STEP });
	await conceptPress(page, send);
}

/** `pressRef`, then waits until the form closed. */
async function sendRef(page: Page, r: RefContent, send: string) {
	await pressRef(page, r, send);
	await waitFor(
		async () => (await refTextBox(page).count()) === 0,
		`${send} is done`,
		CONCEPT_STEP,
	);
}

/** Opens ref `id`'s form; `refSave` presses its Save, whatever comes of it. */
export async function refStartEdit(page: Page, id: string) {
	await conceptPress(page, NAMES.edit(id));
	await refTextBox(page).waitFor({ timeout: CONCEPT_STEP });
}
export const refSave = (page: Page, r: RefContent) =>
	pressRef(page, r, NAMES.save);

/** The owner adds a ref to the open concept. */
export async function refAdd(page: Page, r: RefContent) {
	await conceptPress(page, NAMES.new);
	await sendRef(page, r, NAMES.add);
}

/** The owner edits ref `id` of the open concept. */
export async function refEdit(page: Page, id: string, r: RefContent) {
	await conceptPress(page, NAMES.edit(id));
	await sendRef(page, r, NAMES.save);
}

/** The owner deletes ref `id` of the open concept, and confirms. */
export async function refDelete(page: Page, id: string) {
	await conceptPress(page, NAMES.delete(id));
	await conceptPress(page, NAMES.confirmDelete);
}

/** A stored concept with `refs` (R1, R2, …), its detail open. */
export async function conceptWithRefs(
	page: Page,
	http: string,
	title: string,
	refs: RefContent[],
): Promise<ConceptDoc> {
	const c = await conceptAdd(http, title, `text of ${title}`);
	await openConcept(page, c);
	for (const [i, r] of refs.entries()) {
		await refAdd(page, r);
		await refsAre(
			page,
			refs.slice(0, i + 1).map((x, j) => ({ ...x, id: `R${j + 1}` })),
		);
	}
	return c;
}

/** Ref `id`, opened if it is not, shows `v` rendered, and nothing of `not`. */
export async function refShows(
	page: Page,
	id: string,
	v: Version,
	not: Version[] = [],
) {
	const row = refRow(page, id);
	await row.waitFor({ timeout: CONCEPT_STEP });
	const body = row.locator(".md").filter(seen);
	if ((await body.count()) === 0)
		await row
			.locator(PRESSABLE)
			.filter({ hasText: v.title, ...seen })
			.first()
			.click({ timeout: CONCEPT_STEP });
	const [heading, ...rest] = v.lines;
	await body
		.getByRole("heading", { name: heading, exact: true })
		.waitFor({ timeout: CONCEPT_STEP });
	for (const line of rest)
		await body
			.getByText(line, { exact: true })
			.waitFor({ timeout: CONCEPT_STEP });
	for (const line of not.flatMap((o) => o.lines))
		assert.equal(await row.getByText(line).filter(seen).count(), 0, line);
}

/** The open ref `id` has exactly `versions`, newest first; each can be read. */
export const refVersionsAre = (page: Page, id: string, versions: Version[]) =>
	versionsAre(page, versions, refRow(page, id));

/** The open ticket's detail shows `text`. */
export const ticketShows = (page: Page, text: string) =>
	ticketDetail(page)
		.getByText(text)
		.filter(seen)
		.first()
		.waitFor({ timeout: CONCEPT_STEP });

/** The owner approves draft `id` on its page (the hub sees it, not only the store). */
export async function approveTicketOnPage(
	w: RepoWorld,
	page: Page,
	id: number,
) {
	await openTicket(page, id);
	await button(ticketDetail(page), "Approve").click({ timeout: CONCEPT_STEP });
	await repoStatus(w, id, "ready", CONCEPT_STEP);
}

// The sessions

/** The two kinds of session that may change their concept's refs. */
export const REF_SESSIONS = {
	"a discussion": (w: RepoWorld, page: Page, c: ConceptRow) =>
		discussConcept(w, page, c, "go on"),
	"a planner": (w: RepoWorld, page: Page, c: ConceptRow) =>
		planConcept(w, page, c, GOAL_REPO.name),
};

type Env = Record<string, string>;
type Id = ConceptRow["id"];

const on = (concept?: Id) =>
	concept === undefined ? [] : ["--concept", String(concept)];

/** `r`, which must have worked, as the ref it printed. */
function refDoc(r: RunResult): RefDoc {
	const { id, title, when, text } = JSON.parse(cliOk(r).stdout) as RefDoc;
	return { id, title, when, text };
}

/** `concept ref show`, which must work; `concept`: of that one. */
export const cliRef = async (env: Env, id: string, concept?: Id) =>
	refDoc(await runnerCli(env, [...CLI.show, id, ...on(concept)]));

export const cliRefAdd = (env: Env, r: RefContent, concept?: Id) =>
	runnerCli(
		env,
		[
			...[...CLI.add, "--title", r.title, "--when", r.when, "--text", "-"],
			...on(concept),
		],
		r.text,
	);

export const cliRefEdit = (env: Env, id: string, r: RefContent, concept?: Id) =>
	runnerCli(
		env,
		[
			...[...CLI.edit, id, "--title", r.title, "--when", r.when],
			...["--text", "-", ...on(concept)],
		],
		r.text,
	);

export const cliRefDelete = (env: Env, id: string) =>
	runnerCli(env, [...CLI.delete, id]);

/** What a ticket's session runs to read a ref; `ticketRef`: which must work. */
export const cliTicketRef = (env: Env, id: string) =>
	runnerCli(env, [...CLI.ticketShow, id]);
export const ticketRef = async (env: Env, id: string) =>
	refDoc(await cliTicketRef(env, id));

/** `ticket draft create` on GOAL_REPO that names `refs`. */
export const cliRefDraft = (env: Env, title: string, refs: string[]) =>
	cliDraft(env, title, [], refs);

/** `ticket draft update` that only replaces the refs. */
export const cliDraftRefs = (env: Env, id: number, refs: string[]) =>
	cliDraftGoals(env, id, [], refs);

/** `text` has a line that names ref `r` with all of `parts`. */
export function namesRef(text: string, id: string, parts: string[]) {
	const named = text
		.split("\n")
		.some(
			(l) =>
				new RegExp(`\\b${id}\\b`).test(l) && parts.every((p) => l.includes(p)),
		);
	assert.ok(named, `one line with ${[id, ...parts].join(", ")} in: ${text}`);
}

/** `text` has no line of `v`'s text. */
export function hasNothingOf(text: string, v: Version) {
	for (const line of v.lines) assert.ok(!text.includes(line), line);
}

/** What the rules say of refs, each met by one line that matches all of it. */
const REF_RULES: Record<string, RegExp[]> = {
	"the text holds direction, principles and conclusions": [
		/\btext\b/i,
		/\bdirection\b/i,
		/\bprinciples?\b/i,
		/\bconclusions?\b/i,
	],
	"refs hold details and reasons": [
		/\brefs?\b/i,
		/\bdetails?\b/i,
		/\b(reasons?|reasoning|rationale|why)\b/i,
	],
	"one decision is written in one place": [
		/\bdecisions?\b/i,
		/\b(one|a single) place\b|\bonly once\b|\b(never|not) (in )?both\b/i,
	],
	"the text wins over a ref": [
		/\btext\b/i,
		/\brefs?\b/i,
		/\b(conflict\w*|contradict\w*|disagree\w*|differ)\b/i,
		/\b(wins?|holds|counts|prevails?|precedence|authoritative|decides)\b/i,
	],
};

/** The REF_RULES the system prompt `rules` does not have. */
export const missingRefRules = (rules: string) =>
	missingRules(REF_RULES, rules);
