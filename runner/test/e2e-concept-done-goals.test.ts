/**
 * FOX-235: a concept's page lists its open goals and folds the done ones into
 * 「Done (N)」.
 * The page is headless Chromium, claude is fake, each test has its own hub
 * and runner (`fixtures/repo-world.ts`). Every assumed name is in
 * `fixtures/concept-stages.ts`.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	conceptWithGoals,
	doneLine,
	goalTick,
	goalWorld,
} from "./fixtures/concept-goals.ts";
import { goalBox, goalsSeen } from "./fixtures/concept-stages.ts";
import { CONCEPT_STEP, conceptShown } from "./fixtures/concepts.ts";
import { repoSetup, repoTeardown } from "./fixtures/repo-world.ts";

before(async () => {
	await repoSetup("fox-e2e-concept-done-goals-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

const GOALS = [
	"Dig the beds",
	"Lay the paths",
	"Plant the herbs",
	"Build a shed",
];
const [BEDS, PATHS, HERBS, SHED] = GOALS;

describe("a concept's done goals (FOX-235)", () => {
	test("the open goals are listed, the done ones are only counted in 「Done (2)」; opened, it shows them ticked, and one unticked is listed as open again, after a reload too [FOX-235 AC6]", async () => {
		const { http, page } = await goalWorld();
		await conceptWithGoals(page, http, "Garden", "a quiet place", GOALS);
		await goalTick(page, "G1");
		await goalTick(page, "G3");
		await page.reload();
		await conceptShown(page, "Garden");

		await doneLine(page, 2).waitFor({ timeout: CONCEPT_STEP });
		await goalsSeen(page, GOALS, [PATHS, SHED]);
		for (const g of [PATHS, SHED])
			assert.equal(await goalBox(page, g).isChecked(), false, g);

		await doneLine(page, 2).click({ timeout: CONCEPT_STEP });
		await goalsSeen(page, GOALS, GOALS);
		for (const g of [BEDS, HERBS])
			assert.equal(await goalBox(page, g).isChecked(), true, g);

		await goalBox(page, BEDS).click({ timeout: CONCEPT_STEP });
		await doneLine(page, 1).waitFor({ timeout: CONCEPT_STEP });
		await page.reload();
		await conceptShown(page, "Garden");
		await doneLine(page, 1).waitFor({ timeout: CONCEPT_STEP });
		await goalsSeen(page, GOALS, [BEDS, PATHS, SHED]);
		assert.equal(await goalBox(page, BEDS).isChecked(), false);
	});
});
