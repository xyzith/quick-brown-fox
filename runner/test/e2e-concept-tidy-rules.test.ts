/**
 * FOX-235: the rules a discussion and a concept's planner start with ask them
 * to keep the concept's text short: what is finished or overturned goes.
 * The page is headless Chromium, claude is fake, each test has its own hub
 * and runner (`fixtures/repo-world.ts`). Every assumed name is in
 * `fixtures/concept-stages.ts`.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import { GOAL_REPO, goalWorld } from "./fixtures/concept-goals.ts";
import { missingTidyRules, rulesOf } from "./fixtures/concept-stages.ts";
import {
	conceptAdd,
	discussConcept,
	discussIdea,
	planConcept,
} from "./fixtures/concepts.ts";
import { repoSetup, repoTeardown } from "./fixtures/repo-world.ts";

before(async () => {
	await repoSetup("fox-e2e-concept-tidy-rules-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

describe("the rules for a concept's text (FOX-235)", () => {
	for (const kind of [
		"a discussion of a concept",
		"a discussion of an idea",
		"a planner opened from a concept",
	])
		test(`${kind} is told to shorten finished stages, remove overturned decisions, keep those that still matter and tell the owner what it shortened [FOX-235 AC7]`, async () => {
			const { w, http, page } = await goalWorld();
			const c = await conceptAdd(http, "Garden", "beds and paths");
			const s =
				kind === "a discussion of an idea"
					? await discussIdea(w, page, "a lamp that follows the sun")
					: kind === "a discussion of a concept"
						? await discussConcept(w, page, c, "go on")
						: await planConcept(w, page, c, GOAL_REPO.name);
			assert.deepEqual(missingTidyRules(rulesOf(s.argv)), []);
		});
});
