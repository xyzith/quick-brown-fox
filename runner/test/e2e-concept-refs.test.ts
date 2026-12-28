/**
 * FOX-272: the owner adds, reads, edits and deletes a concept's refs on its page.
 * The page is headless Chromium, claude is fake, each test has its own hub
 * and runner (`fixtures/repo-world.ts`). Every assumed name is in
 * `fixtures/concept-refs.ts`.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import { goalWorld } from "./fixtures/concept-goals.ts";
import {
	conceptWithRefs,
	refAdd,
	refDelete,
	refEdit,
	refOf,
	refSave,
	refShows,
	refStartEdit,
	refsAre,
	refTextBox,
	refVersionsAre,
} from "./fixtures/concept-refs.ts";
import { version } from "./fixtures/concept-stages.ts";
import {
	CONCEPT_STALE,
	CONCEPTS_API,
	conceptApi,
	conceptShown,
	conceptToast,
} from "./fixtures/concepts.ts";
import { repoSetup, repoTeardown } from "./fixtures/repo-world.ts";

before(async () => {
	await repoSetup("fox-e2e-concept-refs-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

const SOIL = version("Soil notes", "Soil");
const FROST = version("Frost dates", "Frost");
const soil = refOf(SOIL, "Before choosing plants");
const frost = refOf(FROST, "When setting a sowing date");

describe("a concept's refs on its page (FOX-272)", () => {
	test("the owner adds refs: the list has each one's id, title and when to read it, opening one shows its text rendered, after a reload too [FOX-272 AC1]", async () => {
		const { http, page } = await goalWorld();
		await conceptWithRefs(page, http, "Garden", [soil, frost]);
		const all = [
			{ id: "R1", ...soil },
			{ id: "R2", ...frost },
		];
		await refShows(page, "R2", FROST);
		await page.reload();
		await conceptShown(page, "Garden");
		await refsAre(page, all);
		await refShows(page, "R1", SOIL);
		await refShows(page, "R2", FROST);
	});

	test("the owner edits a ref twice: the page shows the new text, and each version before it can be opened in full, newest first [FOX-272 AC2]", async () => {
		const { http, page } = await goalWorld();
		await conceptWithRefs(page, http, "Garden", [soil]);
		const second = version("Soil test", "Second");
		const third = version("Soil results", "Third");
		await refEdit(page, "R1", refOf(second, soil.when));
		await refsAre(page, [{ id: "R1", ...refOf(second, soil.when) }]);
		await refShows(page, "R1", second, [SOIL]);
		await refEdit(page, "R1", refOf(third, "After the soil test"));
		await refsAre(page, [{ id: "R1", ...refOf(third, "After the soil test") }]);
		await page.reload();
		await conceptShown(page, "Garden");
		await refShows(page, "R1", third, [SOIL, second]);
		await refVersionsAre(page, "R1", [second, SOIL]);
	});

	test("the owner deletes the last ref and confirms: it leaves the list, and the next new ref gets another id [FOX-272 AC9]", async () => {
		const { http, page } = await goalWorld();
		await conceptWithRefs(page, http, "Garden", [soil, frost]);
		await refDelete(page, "R2");
		await refsAre(page, [{ id: "R1", ...soil }]);
		await page.reload();
		await conceptShown(page, "Garden");
		await refsAre(page, [{ id: "R1", ...soil }]);
		const water = version("Watering", "Water");
		await refAdd(page, refOf(water, "Before laying pipes"));
		await refsAre(page, [
			{ id: "R1", ...soil },
			{ id: "R3", ...refOf(water, "Before laying pipes") },
		]);
		await refShows(page, "R3", water);
	});

	test("a ref's save refused over a version this page never heard of says so and shows that version, the typed text stays (FOX-272)", async () => {
		const { http, page } = await goalWorld();
		const c = await conceptWithRefs(page, http, "Garden", [soil]);
		await refShows(page, "R1", SOIL);
		await refStartEdit(page, "R1");
		// The page cannot read the change its hint is about, as when the
		// socket was down.
		const url = `**${CONCEPTS_API}/${c.id}`;
		const failed = page.waitForEvent("requestfailed", (r) =>
			r.url().endsWith(`${CONCEPTS_API}/${c.id}`),
		);
		await page.route(url, (r) => r.abort());
		const theirs = version("Soil test", "Second");
		const put = await conceptApi(http, "PUT", `/${c.id}/refs/R1`, {
			...refOf(theirs, soil.when),
			rev: 1,
		});
		assert.equal(put.status, 200);
		await failed;
		await page.unroute(url);
		await refShows(page, "R1", SOIL);
		const mine = refOf(version("Mine", "Mine"), soil.when);
		await refSave(page, mine);
		await refShows(page, "R1", theirs, [SOIL]);
		await conceptToast(page)
			.filter({ hasText: CONCEPT_STALE, visible: true })
			.waitFor({ timeout: 1_000 });
		assert.equal(await refTextBox(page).inputValue(), mine.text);
	});
});
