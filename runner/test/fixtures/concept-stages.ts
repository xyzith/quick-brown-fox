/**
 * What FOX-235 adds to a concept, as its e2e tests drive it: every label,
 * selector and wording they assume is here and nowhere else. On top of
 * `concepts.ts` and `concept-goals.ts`.
 *
 * The page: the Goals part lists the open goals and has the done ones under
 * a 「Done (N)」 line (`doneLine` in `concept-goals.ts`), closed until
 * pressed. Start planning's box 「What to do this time」 is `planConcept`'s, in
 * `concepts.ts`. A line named like
 * 「Earlier versions (N)」 opens a list with the same name, one item per
 * version, newest first; pressing an item's control shows that version's
 * title and full text.
 *
 * The CLI: a planner opened from a concept uses the same `concept show`,
 * `concept update` and `concept goal` as a discussion does.
 */
import assert from "node:assert/strict";
import type { Locator, Page } from "playwright";
import {
	CONCEPT_STEP,
	conceptPress,
	conceptShown,
	conceptsTab,
	conceptTextBox,
	conceptTitleBox,
} from "./concepts.ts";
import type { RunResult } from "./util.ts";
import { waitFor } from "./util.ts";

const seen = { visible: true } as const;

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

const VERSIONS = /\b(earlier|previous|older|old|past) versions?\b/i;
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

/**
 * The open concept, or the open ref whose item is `scope`, has exactly
 * `versions`, newest first; each can be read.
 */
export async function versionsAre(
	page: Page,
	versions: Version[],
	scope: Locator = conceptsTab(page),
) {
	await scope
		.locator(PRESSABLE)
		.filter({ hasText: VERSIONS, ...seen })
		.first()
		.click({ timeout: CONCEPT_STEP });
	// Direct children only: an old text may have lists of its own.
	const rows = scope.getByRole("list", { name: VERSIONS }).locator("> li");
	await waitFor(
		async () => (await rows.count()) === versions.length,
		`${versions.length} earlier versions`,
		CONCEPT_STEP,
	);
	for (const [i, v] of versions.entries()) {
		const row = rows.nth(i);
		await row.locator(PRESSABLE).first().click({ timeout: CONCEPT_STEP });
		await row
			.getByText(v.title)
			.filter(seen)
			.first()
			.waitFor({ timeout: CONCEPT_STEP });
		for (const line of v.lines)
			await row
				.getByText(line, { exact: true })
				.filter(seen)
				.first()
				.waitFor({ timeout: CONCEPT_STEP });
	}
}

// The done goals

/** The goals the open detail shows now, by their text. */
export const goalSeen = (page: Page, text: string) =>
	conceptsTab(page).getByText(text, { exact: true }).filter(seen);

/** The checkbox of the goal shown with `text`. */
export const goalBox = (page: Page, text: string) =>
	conceptsTab(page)
		.getByRole("listitem")
		.filter({ hasText: text })
		.getByRole("checkbox");

/** Of `all`, the page shows exactly the goals `shown`. */
export const goalsSeen = (page: Page, all: string[], shown: string[]) =>
	waitFor(
		async () => {
			const n = await Promise.all(all.map((t) => goalSeen(page, t).count()));
			return all.every((t, i) => n[i] === (shown.includes(t) ? 1 : 0));
		},
		`of the goals only ${shown.join(", ")} shown`,
		CONCEPT_STEP,
	);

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
