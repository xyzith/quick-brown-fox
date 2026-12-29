/**
 * FOX-235: a planner opened from a concept is told what the owner wants this
 * time, and may change that one concept while it drafts its tickets.
 * The page is headless Chromium, claude is fake, each test has its own hub
 * and runner (`fixtures/repo-world.ts`). Every assumed name is in
 * `fixtures/concept-stages.ts`.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	cliGoal,
	cliOk,
	cliShow,
	conceptWithGoals,
	GOAL_REPO,
	goalTick,
	goalWorld,
	plainPlanner,
} from "./fixtures/concept-goals.ts";
import { cliRefused, ownerSaves } from "./fixtures/concept-stages.ts";
import {
	CONCEPT_STALE,
	CONCEPT_STEP,
	conceptAdd,
	conceptBody,
	conceptCliCreate,
	conceptCliUpdate,
	conceptGet,
	conceptList,
	conceptPress,
	conceptSession,
	conceptShown,
	conceptShows,
	conceptToast,
	openConcept,
	planConcept,
	planWishBox,
} from "./fixtures/concepts.ts";
import { repoDevice, repoSetup, repoTeardown } from "./fixtures/repo-world.ts";

before(async () => {
	await repoSetup("fox-e2e-concept-planner-edits-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

/** Several lines, so "the full text" means all of it. */
const TEXT = "# What grows\n\nopening line\n\n- raised beds\n\nclosing line";

describe("a concept's planner (FOX-235)", () => {
	test("Start planning with 「what to do this time」 filled in: the planner's first message has the concept's full text and goals and those words [FOX-235 AC1]", async () => {
		const wish = "Only the watering, before the summer";
		const { w, http, page } = await goalWorld();
		const c = await conceptWithGoals(page, http, "Garden", TEXT, [
			"Dig the beds",
			"Water by itself",
		]);
		await goalTick(page, "G1");
		const s = await planConcept(w, page, c, GOAL_REPO.name, wish);
		for (const part of [
			"Garden",
			TEXT,
			"G1 [x] Dig the beds",
			"G2 [ ] Water by itself",
			wish,
		])
			assert.ok(s.first.includes(part), `${part} in: ${s.first}`);
		assert.doesNotMatch(s.first, /\b(undefined|null)\b/);
	});

	test("a 「what to do this time」 too long to send is refused with the reason and stays whole in its box [FOX-235 AC1]", async () => {
		const { http, page } = await goalWorld();
		await openConcept(page, await conceptAdd(http, "Garden", TEXT));
		const box = planWishBox(page);
		await box.focus({ timeout: CONCEPT_STEP });
		// As a paste does, unlike fill(): a maxlength would cut it.
		await page.keyboard.insertText("x".repeat(5000));
		await conceptPress(page, "Start planning");
		await conceptToast(page)
			.filter({ hasText: /too long/i })
			.waitFor({ timeout: CONCEPT_STEP });
		assert.equal((await box.inputValue()).length, 5000);
	});

	for (const from of ["concept A", "no concept"])
		test(`a planner opened from ${from} cannot change ${from === "concept A" ? "concept B, though it can change A" : "any concept"}: each try is refused and changes nothing [FOX-235 AC3]`, async () => {
			const { w, http, page } = await goalWorld();
			const a = await conceptAdd(http, "Concept A", "text of a");
			const b = await conceptWithGoals(page, http, "Concept B", "text of b", [
				"Measure the wall",
				"Hang the shelf",
			]);
			await goalTick(page, "G2");
			const own = from === "concept A";
			const s = own
				? await planConcept(w, page, a, GOAL_REPO.name)
				: await conceptSession(w, await plainPlanner(await repoDevice(w)));
			// So a refusal below is not of every change.
			if (own) cliOk(await conceptCliUpdate(s.env, "a by its planner"));
			// Reading B does not make it the planner's.
			await cliShow(s.env, b.id);
			const stored = () =>
				Promise.all([a, b].map((c) => conceptGet(http, c.id)));
			const before = await stored();

			for (const c of own ? [b] : [a, b]) {
				const evil = { id: c.id, title: "evil" };
				cliRefused(
					`update ${c.title}`,
					await conceptCliUpdate(s.env, "evil", evil),
				);
				for (const change of [
					["add", "evil"],
					["edit", "G1", "evil"],
					["check", "G1"],
					["uncheck", "G2"],
					["delete", "G1"],
				])
					cliRefused(
						`goal ${change.join(" ")} on ${c.title}`,
						await cliGoal(s.env, change, c.id),
					);
			}
			if (!own) {
				cliRefused("update", await conceptCliUpdate(s.env, "evil"));
				cliRefused("goal add", await cliGoal(s.env, ["add", "evil"]));
			}
			cliRefused("create", await conceptCliCreate(s.env, "evil", "evil"));
			assert.deepEqual(await stored(), before);
			assert.equal((await conceptList(http)).length, 2);
			await openConcept(page, b);
			await conceptShows(conceptBody(page), "text of b");
		});

	for (const read of ["in its first message", "with concept show"])
		test(`the owner saves an edit after the planner read the concept ${read}: the planner's update is refused and the owner's version stays; once read again it can update [FOX-235 AC4]`, async () => {
			const { w, http, page } = await goalWorld();
			const c = await conceptAdd(http, "Garden", TEXT);
			const s = await planConcept(w, page, c, GOAL_REPO.name);
			if (read === "with concept show") await cliShow(s.env);
			await openConcept(page, c);
			await ownerSaves(page, "Garden by the owner", "words of the owner");
			const owners = await conceptGet(http, c.id);

			// Trying once more without reading does not help.
			for (const what of ["first try", "second try"]) {
				const r = await conceptCliUpdate(s.env, "from the old version", {
					title: "old",
				});
				cliRefused(what, r);
				assert.match(r.stderr, CONCEPT_STALE, what);
				assert.deepEqual(await conceptGet(http, c.id), owners, what);
			}
			await page.reload();
			await conceptShown(page, "Garden by the owner");
			await conceptShows(conceptBody(page), "words of the owner");

			const again = await cliShow(s.env);
			assert.equal(again.title, "Garden by the owner");
			assert.equal(again.text.trim(), "words of the owner");
			cliOk(await conceptCliUpdate(s.env, "words of the owner, and a pond"));
			await conceptShows(conceptBody(page), "words of the owner, and a pond");
		});
});
