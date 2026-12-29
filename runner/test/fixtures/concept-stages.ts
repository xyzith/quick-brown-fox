/**
 * What FOX-235 adds to a concept, as its e2e tests drive it: every label,
 * selector and wording they assume is here and nowhere else. On top of
 * `concepts.ts` and `concept-goals.ts`.
 *
 * The page: the Goals part lists the open goals and has the done ones under
 * a 「Done (N)」 line (`doneLine` in `concept-goals.ts`), closed until
 * pressed. Start planning's box 「What to do this time」 is `planConcept`'s, in
 * `concepts.ts`.
 *
 * The CLI: a planner opened from a concept uses the same `concept show`,
 * `concept update` and `concept goal` as a discussion does.
 */
import assert from "node:assert/strict";
import type { Page } from "playwright";
import {
	CONCEPT_STEP,
	conceptPress,
	conceptShown,
	conceptTextBox,
	conceptTitleBox,
} from "./concepts.ts";
import type { RunResult } from "./util.ts";

// Edit and the earlier versions

/** The owner's Edit of the open concept: both boxes, Save, stored. */
export async function ownerSaves(page: Page, title: string, text: string) {
	await conceptPress(page, "Edit");
	await conceptTitleBox(page).fill(title, { timeout: CONCEPT_STEP });
	await conceptTextBox(page).fill(text, { timeout: CONCEPT_STEP });
	await conceptPress(page, "Save");
	await conceptShown(page, title);
	await conceptTextBox(page).waitFor({
		state: "hidden",
		timeout: CONCEPT_STEP,
	});
}

export const PRESSABLE = "summary, button, a";

/** A version's title and text; `lines` = each of its lines as rendered. */
export interface Version {
	title: string;
	text: string;
	lines: string[];
}

/** A several-part text about `what`, so that "full" means all of it. */
export function version(title: string, what: string): Version {
	const lines = [
		`${what} heading`,
		`${what} opening words`,
		`${what} list item`,
		`${what} closing words`,
	];
	const [h, open, item, close] = lines;
	return { title, text: `# ${h}\n\n${open}\n\n- ${item}\n\n${close}`, lines };
}

// Refusals and rules

/** The CLI refused `r` for a reason, not for a command the CLI does not know. */
export function cliRefused(what: string, r: RunResult) {
	assert.notEqual(r.code, 0, `${what}: refused`);
	assert.ok(r.stderr.trim(), `${what}: says why`);
	assert.doesNotMatch(r.stderr, /unknown (\w+ )?(argument|command)/i, what);
}

/** The system prompt a session was started with. */
export function rulesOf(argv: string[]) {
	const at = argv.indexOf("--append-system-prompt");
	assert.notEqual(at, -1, "it has a system prompt");
	return argv[at + 1];
}

/**
 * What the rules ask of an update of the text, each met by one line (a
 * bullet) of the prompt that matches all its patterns.
 */
const TIDY: Record<string, RegExp[]> = {
	"finished stages become a short summary": [
		/\b(stage|phase|step)s?\b/i,
		/\b(finished|completed?|done)\b/i,
		/\b(one or two|summar\w+|short\w*|condens\w+)\b/i,
	],
	"overturned decisions go": [
		/\bdecisions?\b/i,
		/\b(remov\w+|drop\w*|delet\w+|tak\w+ out|leav\w+ out)\b/i,
		/\b(overturned|superseded|reversed|replaced|outdated|obsolete|no longer)\b/i,
	],
	"decisions that still matter stay": [
		/\bdecisions?\b/i,
		/\b(keep|stays?|retain|preserve)\b/i,
		/\b(still|later|future) (affects?|matters?|shapes?|bears?|guides?|binds?|counts?|appl(y|ies))\b|\b(later|future|coming|remaining) (work|stages?|phases?|steps?|goals?)\b/i,
	],
	"the owner is told what was shortened": [
		/\btell the owner\b/i,
		/\b(shorten\w*|condens\w+|summari\w+|cut)\b/i,
	],
};

/** The rules of `table` that no single line of the system prompt `rules` meets. */
export const missingRules = (table: Record<string, RegExp[]>, rules: string) =>
	Object.entries(table)
		.filter(
			([, all]) =>
				!rules.split("\n").some((line) => all.every((p) => p.test(line))),
		)
		.map(([what]) => what);

/** The TIDY rules the system prompt `rules` does not have. */
export const missingTidyRules = (rules: string) => missingRules(TIDY, rules);
