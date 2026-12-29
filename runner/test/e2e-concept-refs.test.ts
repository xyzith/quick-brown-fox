/**
 * FOX-272: a ref's save on its page refused over a version it never heard of.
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
	refOf,
	refSave,
	refShows,
	refStartEdit,
	refTextBox,
} from "./fixtures/concept-refs.ts";
import { version } from "./fixtures/concept-stages.ts";
import {
	CONCEPT_STALE,
	CONCEPTS_API,
	conceptApi,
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
const soil = refOf(SOIL, "Before choosing plants");

describe("a concept's refs on its page (FOX-272)", () => {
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
