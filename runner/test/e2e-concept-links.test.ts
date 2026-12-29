/**
 * FOX-215: the tickets that link to a concept and to the goals they finish: a
 * done ticket ticks those goals, and the link is no part of what the owner
 * signed. The page is headless Chromium, claude is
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
	cliOk,
	conceptTicket,
	conceptWithGoals,
	GOAL_REPO,
	goalDelete,
	goalEdit,
	goalsAre,
	goalTick,
	goalWorld,
} from "./fixtures/concept-goals.ts";
import { conceptShown, openConcept, planConcept } from "./fixtures/concepts.ts";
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

before(async () => {
	await repoSetup("fox-e2e-concept-links-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

describe("planning from a concept (FOX-215)", () => {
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
});
