/**
 * FOX-215: planning from a concept and the tickets it gives: Start planning
 * leaves the concept in the main list, the planner's drafts link to it and
 * to the goals they finish, a done ticket ticks those goals, and the link is
 * no part of what the owner signed. The page is headless Chromium, claude is
 * fake, each test has its own hub and runner (`fixtures/repo-world.ts`).
 * Every assumed name is in `fixtures/concept-goals.ts`.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { signAuthorization, specHash } from "@fox/shared";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	cliDraft,
	cliDraftGoals,
	cliDraftId,
	cliGoal,
	cliOk,
	cliShow,
	conceptButton,
	conceptTicket,
	conceptWithGoals,
	GOAL_REPO,
	goalDelete,
	goalEdit,
	goalsAre,
	goalTick,
	goalWorld,
	plainPlanner,
	ticketConceptLink,
	ticketText,
} from "./fixtures/concept-goals.ts";
import {
	CONCEPT_STEP,
	conceptAdd,
	conceptCliCreate,
	conceptCliUpdate,
	conceptGet,
	conceptIsArchived,
	conceptList,
	conceptPress,
	conceptSession,
	conceptShown,
	conceptsAre,
	openConcept,
	planConcept,
} from "./fixtures/concepts.ts";
import { autoStart } from "./fixtures/reassign.ts";
import {
	repoApprove,
	repoDevice,
	repoDeviceKey,
	repoHandInReady,
	repoSetup,
	repoStatus,
	repoTeardown,
	repoTicket,
} from "./fixtures/repo-world.ts";
import { openTicket, ticketHead } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

before(async () => {
	await repoSetup("fox-e2e-concept-links-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

describe("planning from a concept (FOX-215)", () => {
	test("Start planning opens its planner and leaves the concept in the main list, not archived, after a reload too; Archive archives it [FOX-215 AC5]", async () => {
		const { w, http, page } = await goalWorld();
		const c = await conceptAdd(http, "Garden", "beds");
		await planConcept(w, page, c, GOAL_REPO.name);
		await conceptsAre(page, ["Garden"], []);
		await page.reload();
		await conceptsAre(page, ["Garden"], []);
		assert.deepEqual(await conceptGet(http, c.id), c);
		await openConcept(page, c);
		await conceptIsArchived(page, false);
		await conceptPress(page, "Archive");
		await conceptIsArchived(page, true);
		await conceptsAre(page, [], ["Garden"]);
	});

	test("a draft made by a concept's planner for one goal: the ticket shows the concept and that goal, the concept lists the ticket with its title and status and leads to it [FOX-215 AC6]", async () => {
		const { w, http, page } = await goalWorld();
		await autoStart(w, await repoDevice(w), "nova", false);
		const c = await conceptWithGoals(page, http, "Garden", "beds", [
			"Dig the beds",
			"Lay the paths",
		]);
		const s = await planConcept(w, page, c, GOAL_REPO.name);
		const id = cliDraftId(await cliDraft(s.env, "Path stones", ["G2"]));

		await openTicket(page, id);
		await ticketConceptLink(page, c).waitFor({ timeout: CONCEPT_STEP });
		const shown = await ticketText(page);
		assert.match(shown, /G2(?!\d)/);
		assert.ok(shown.includes("Lay the paths"), shown);
		assert.ok(!shown.includes("Dig the beds"), "only the goal it lists");

		await ticketConceptLink(page, c).click({ timeout: CONCEPT_STEP });
		await conceptShown(page, "Garden");
		await conceptTicket(page, id, "Path stones", "Draft");
		await repoApprove(w, id);
		await page.reload();
		await conceptShown(page, "Garden");
		const link = await conceptTicket(page, id, "Path stones", "Approved");
		await link.click({ timeout: CONCEPT_STEP });
		await ticketHead(page, id).waitFor({ timeout: CONCEPT_STEP });
	});

	test("a goal the concept does not have is refused by name: no draft is made, and an existing draft keeps its goal [FOX-215 AC6]", async () => {
		const { w, http, page } = await goalWorld();
		const c = await conceptWithGoals(page, http, "Garden", "beds", [
			"Dig the beds",
		]);
		const s = await planConcept(w, page, c, GOAL_REPO.name);
		const id = cliDraftId(await cliDraft(s.env, "Dig", ["G1"]));
		for (const r of [
			await cliDraft(s.env, "Nothing", ["G9"]),
			await cliDraftGoals(s.env, id, ["G9"]),
		]) {
			assert.notEqual(r.code, 0, "refused");
			assert.match(r.stderr, /\bG9\b/);
			assert.doesNotMatch(r.stderr, /unknown argument/);
		}
		assert.deepEqual(
			w.tickets.list().map((t) => t.title),
			["Dig"],
		);
		await openTicket(page, id);
		await ticketConceptLink(page, c).waitFor({ timeout: CONCEPT_STEP });
		assert.ok(
			(await ticketText(page)).includes("Dig the beds"),
			"still linked to G1",
		);
	});

	test("an approved ticket whose goals are reworded, ticked and deleted keeps its spec hash and stored authorization, and starts on it [FOX-215 AC7]", async () => {
		const { w, http, page } = await goalWorld();
		const d = await repoDevice(w);
		await autoStart(w, d, "nova", false);
		const c = await conceptWithGoals(page, http, "Garden", "beds", [
			"Dig the beds",
			"Lay the paths",
		]);
		const s = await planConcept(w, page, c, GOAL_REPO.name);
		const id = cliDraftId(await cliDraft(s.env, "Both", ["G1", "G2"]));
		await repoApprove(w, id);
		const approved = repoTicket(w, id);
		const hash = await specHash(approved);

		await openConcept(page, c);
		await goalEdit(page, "G1", "Raise the beds");
		await goalTick(page, "G1");
		await goalDelete(page, "G2");

		const now = repoTicket(w, id);
		assert.equal(now.status, "ready");
		assert.equal(await specHash(now), hash);
		assert.ok(now.authorization, "still authorized");
		assert.deepEqual(now.authorization, approved.authorization);
		// The runner checks the authorization against the ticket at the start.
		await autoStart(w, d, "nova", true);
		await repoStatus(w, id, "running");
	});

	test("the goals a ticket lists are not in what the owner signs: an authorization signed before the planner changed them still approves it [FOX-215 AC7]", async () => {
		const { w, http, page } = await goalWorld();
		await autoStart(w, await repoDevice(w), "nova", false);
		const c = await conceptWithGoals(page, http, "Garden", "beds", [
			"Dig the beds",
			"Lay the paths",
		]);
		const s = await planConcept(w, page, c, GOAL_REPO.name);
		const id = cliDraftId(await cliDraft(s.env, "One", ["G1"]));
		const hash = await specHash(repoTicket(w, id));
		const signed = await signAuthorization(repoDeviceKey(), repoTicket(w, id));
		cliOk(await cliDraftGoals(s.env, id, ["G2"]));
		assert.equal(await specHash(repoTicket(w, id)), hash);
		w.tickets.setStatusByUser(id, "ready", undefined, signed);
		assert.equal(repoTicket(w, id).status, "ready");
	});

	test("two tickets of one concept accepted: the one listing no goal ticks nothing, the one listing G1 ticks only G1, and the owner can untick it [FOX-215 AC8]", async () => {
		const { w, http, page } = await goalWorld();
		const d = await repoDevice(w);
		await autoStart(w, d, "nova", false);
		const c = await conceptWithGoals(page, http, "Garden", "beds", [
			"Dig the beds",
			"Lay the paths",
			"Plant the herbs",
		]);
		await goalTick(page, "G3");
		const s = await planConcept(w, page, c, GOAL_REPO.name);
		const part = cliDraftId(await cliDraft(s.env, "Part of it", []));
		const whole = cliDraftId(await cliDraft(s.env, "All of G1", ["G1"]));
		const goals = (g1: boolean) => [
			{ id: "G1", text: "Dig the beds", done: g1 },
			{ id: "G2", text: "Lay the paths", done: false },
			{ id: "G3", text: "Plant the herbs", done: true },
		];
		/** Approved, handed in, accepted by the owner's device, done. */
		const accepted = async (id: number, file: string) => {
			await repoApprove(w, id);
			await repoHandInReady(w, id, GOAL_REPO, file);
			await d.accept(repoTicket(w, id));
			await repoStatus(w, id, "done");
		};
		await openConcept(page, c);
		await accepted(part, "part.txt");
		await conceptTicket(page, part, "Part of it", "Done");
		await goalsAre(page, goals(false));
		await accepted(whole, "whole.txt");
		await goalsAre(page, goals(true));
		await goalTick(page, "G1");
		await page.reload();
		await conceptShown(page, "Garden");
		await goalsAre(page, goals(false));
	});

	for (const from of ["a concept", "no concept"])
		test(`a planner opened from ${from} reads a concept's text and goals; every change to a concept but its own is refused and none changes [FOX-215 AC9]`, async () => {
			const { w, http, page } = await goalWorld();
			const garden = await conceptAdd(http, "Garden", "beds");
			const kitchen = await conceptWithGoals(
				page,
				http,
				"Kitchen",
				"new shelves",
				["Measure the wall"],
			);
			const s =
				from === "a concept"
					? await planConcept(w, page, garden, GOAL_REPO.name)
					: await conceptSession(w, await plainPlanner(await repoDevice(w)));
			const read = {
				title: "Kitchen",
				text: "new shelves",
				goals: [{ id: "G1", text: "Measure the wall", done: false }],
			};
			assert.deepEqual(await cliShow(s.env, kitchen.id), read);
			// Its own it may change since FOX-235 (e2e-concept-planner-edits).
			const others = from === "a concept" ? [kitchen] : [garden, kitchen];
			const stored = await Promise.all(
				[garden, kitchen].map((c) => conceptGet(http, c.id)),
			);
			for (const [what, r] of [
				["create", await conceptCliCreate(s.env, "evil", "evil")],
				...(await Promise.all(
					others.flatMap((c) => [
						conceptCliUpdate(s.env, "evil", { id: c.id }).then(
							(r) => [`update ${c.title}`, r] as const,
						),
						cliGoal(s.env, ["add", "evil"], c.id).then(
							(r) => [`add a goal to ${c.title}`, r] as const,
						),
					]),
				)),
				...(from === "no concept"
					? [["update", await conceptCliUpdate(s.env, "evil")] as const]
					: []),
				["tick", await cliGoal(s.env, ["check", "G1"], kitchen.id)],
			] as const) {
				assert.notEqual(r.code, 0, `${what}: refused`);
				assert.ok(r.stderr.trim(), `${what}: says why`);
			}
			assert.equal((await conceptList(http)).length, 2);
			assert.deepEqual(
				await Promise.all([garden, kitchen].map((c) => conceptGet(http, c.id))),
				stored,
			);
			assert.deepEqual(await cliShow(s.env, kitchen.id), read);
			// On the page too, with its usual controls.
			await openConcept(page, kitchen);
			await waitFor(
				async () => (await conceptButton(page, "Edit").count()) === 1,
				"the detail's actions",
				CONCEPT_STEP,
			);
			await goalsAre(page, read.goals);
		});
});
