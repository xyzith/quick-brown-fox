/**
 * FOX-215: a concept's goals, on its page and from its discussion.
 * The page is headless Chromium, claude is fake,
 * each test has its own hub and runner (`fixtures/repo-world.ts`). Every
 * assumed name is in `fixtures/concept-goals.ts`. The tickets linked to a
 * concept: `e2e-concept-links.test.ts`.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	cliGoal,
	cliOk,
	cliShow,
	conceptWithGoals,
	goalsAre,
	goalTick,
	goalWorld,
} from "./fixtures/concept-goals.ts";
import {
	CONCEPT_STEP,
	conceptAdd,
	conceptBody,
	conceptCliUpdate,
	conceptGet,
	conceptPress,
	conceptShown,
	conceptShows,
	conceptTextBox,
	discussConcept,
	openConcept,
} from "./fixtures/concepts.ts";
import { repoSetup, repoTeardown } from "./fixtures/repo-world.ts";
import { sleep } from "./fixtures/util.ts";

before(async () => {
	await repoSetup("fox-e2e-concept-goals-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

describe("concept goals (FOX-215)", () => {
	test("a goal ticked after a discussion read the concept: its update of the text is taken, and the goal stays ticked [FOX-215 AC3]", async () => {
		const { w, http, page } = await goalWorld();
		const c = await conceptWithGoals(page, http, "Garden", "old text", [
			"Dig the beds",
			"Lay the paths",
		]);
		const s = await discussConcept(w, page, c, "improve it");
		await cliShow(s.env);
		await openConcept(page, c);
		await goalTick(page, "G1");
		cliOk(await conceptCliUpdate(s.env, "text by the session"));
		await conceptShows(conceptBody(page), "text by the session");
		await page.reload();
		await conceptShown(page, "Garden");
		await goalsAre(page, [
			{ id: "G1", text: "Dig the beds", done: true },
			{ id: "G2", text: "Lay the paths", done: false },
		]);
	});

	test("a goal ticked while another page has Edit open: Save there is taken, and the goal stays ticked [FOX-215 AC3]", async () => {
		const { http, page } = await goalWorld();
		const c = await conceptWithGoals(page, http, "Garden", "old text", [
			"Dig the beds",
			"Lay the paths",
		]);
		const other = await page.context().newPage();
		await openConcept(other, c);
		await conceptPress(other, "Edit");
		await conceptTextBox(other).fill("edited text", { timeout: CONCEPT_STEP });
		await goalTick(page, "G1");
		// Let the change's hint reach the page with the open form.
		await sleep(400);
		await conceptPress(other, "Save");
		await conceptShows(conceptBody(other), "edited text");
		await other.reload();
		await conceptShown(other, "Garden");
		await conceptShows(conceptBody(other), "edited text");
		await goalsAre(other, [
			{ id: "G1", text: "Dig the beds", done: true },
			{ id: "G2", text: "Lay the paths", done: false },
		]);
	});

	test("a discussion reads another concept's text and goals but cannot change it, and still updates its own afterwards [FOX-215 AC4]", async () => {
		const { w, http, page } = await goalWorld();
		const own = await conceptAdd(http, "Garden", "beds");
		const other = await conceptWithGoals(page, http, "Kitchen", "new shelves", [
			"Measure the wall",
		]);
		await goalTick(page, "G1");
		const s = await discussConcept(w, page, own, "compare with the kitchen");
		const before = {
			title: "Kitchen",
			text: "new shelves",
			goals: [{ id: "G1", text: "Measure the wall", done: true }],
		};
		assert.deepEqual(await cliShow(s.env, other.id), before);
		for (const [what, r] of [
			["text", conceptCliUpdate(s.env, "evil", { id: other.id })],
			["add a goal", cliGoal(s.env, ["add", "evil"], other.id)],
			["untick a goal", cliGoal(s.env, ["uncheck", "G1"], other.id)],
			["delete a goal", cliGoal(s.env, ["delete", "G1"], other.id)],
		] as const) {
			const { code, stderr } = await r;
			assert.notEqual(code, 0, `${what}: refused`);
			assert.ok(stderr.trim(), `${what}: says why`);
		}
		assert.deepEqual(await cliShow(s.env, other.id), before);
		// Reading the other one did not make it the session's.
		cliOk(await conceptCliUpdate(s.env, "beds by the session"));
		assert.equal(
			(await conceptGet(http, own.id)).text.trim(),
			"beds by the session",
		);
		assert.deepEqual(await cliShow(s.env, other.id), before);
	});
});
