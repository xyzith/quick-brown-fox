/**
 * FOX-215: a concept's goals, on its page and from its discussion, and 「New
 * concept」 as a discussion. The page is headless Chromium, claude is fake,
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
	goalAdd,
	goalDelete,
	goalEdit,
	goalsAre,
	goalTick,
	goalWorld,
} from "./fixtures/concept-goals.ts";
import {
	CONCEPT_STEP,
	chatOpened,
	conceptAdd,
	conceptBody,
	conceptCliCreate,
	conceptCliUpdate,
	conceptGet,
	conceptList,
	conceptPress,
	conceptRow,
	conceptSession,
	conceptShown,
	conceptShows,
	conceptTextBox,
	conceptTitleBox,
	discussConcept,
	newConcept,
	openConcept,
	openConcepts,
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
	test("New concept asks for an idea, with no Title or Text box, and opens a discussion; the concept it records is in the list with its text and goals [FOX-215 AC1]", async () => {
		const { w, http, page } = await goalWorld();
		const start = await newConcept(page, "a lamp that follows the sun");
		assert.equal(await conceptTitleBox(page).count(), 0, "no Title box");
		assert.equal(await conceptTextBox(page).count(), 0, "no Text box");
		await start();
		const s = await conceptSession(w, await chatOpened(page));
		assert.ok(s.first.includes("a lamp that follows the sun"), s.first);
		assert.deepEqual(await conceptList(http), []);
		cliOk(
			await conceptCliCreate(s.env, "Sun lamp", "first version text", [
				"Pick a motor",
				"Track the sun",
			]),
		);
		await openConcepts(page);
		await conceptRow(page, "Sun lamp").click({ timeout: CONCEPT_STEP });
		await conceptShown(page, "Sun lamp");
		await conceptShows(conceptBody(page), "first version text");
		await goalsAre(page, [
			{ id: "G1", text: "Pick a motor", done: false },
			{ id: "G2", text: "Track the sun", done: false },
		]);
	});

	test("goals added, reworded and deleted on the page are right after a reload: a reworded goal keeps its id, a new one does not take a deleted one's [FOX-215 AC2]", async () => {
		const { http, page } = await goalWorld();
		const c = await conceptAdd(http, "Garden", "beds and paths");
		await openConcept(page, c);
		await goalAdd(page, "Dig the beds");
		await goalAdd(page, "Lay the paths");
		await goalsAre(page, [
			{ id: "G1", text: "Dig the beds", done: false },
			{ id: "G2", text: "Lay the paths", done: false },
		]);
		await goalEdit(page, "G1", "Raise the beds");
		await goalDelete(page, "G2");
		await goalsAre(page, [{ id: "G1", text: "Raise the beds", done: false }]);
		await goalAdd(page, "Plant the herbs");
		const now = [
			{ id: "G1", text: "Raise the beds", done: false },
			{ id: "G3", text: "Plant the herbs", done: false },
		];
		await goalsAre(page, now);
		await page.reload();
		await conceptShown(page, "Garden");
		await goalsAre(page, now);
	});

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

	test("a discussion changes its concept's goals and the open page shows them [FOX-215 AC4]", async () => {
		const { w, http, page } = await goalWorld();
		const c = await conceptWithGoals(page, http, "Garden", "beds", [
			"Dig the beds",
			"Lay the paths",
		]);
		const s = await discussConcept(w, page, c, "rework the goals");
		await openConcept(page, c);
		cliOk(await cliGoal(s.env, ["add", "Plant the herbs"]));
		cliOk(await cliGoal(s.env, ["edit", "G1", "Raise the beds"]));
		cliOk(await cliGoal(s.env, ["delete", "G2"]));
		cliOk(await cliGoal(s.env, ["check", "G3"]));
		const now = [
			{ id: "G1", text: "Raise the beds", done: false },
			{ id: "G3", text: "Plant the herbs", done: true },
		];
		await goalsAre(page, now);
		assert.deepEqual((await cliShow(s.env)).goals, now);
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
