/**
 * FOX-323: a ticket's artifacts at its hand-in and after another ticket's
 * Accept. Helpers: fixtures/artifacts.ts.
 */
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { after, afterEach, before, describe, test } from "node:test";
import { answerTicket } from "./fixtures/art-answer.ts";
import {
	artifactAccept,
	artifactAdd,
	artifactCard,
	artifactCardSays,
	artifactCommit,
	artifactCount,
	artifactDone,
	artifactFile,
	artifactHandIn,
	artifactPage,
	artifactReload,
	GREEN,
	RED,
} from "./fixtures/artifacts.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import {
	finishHandIn,
	finishSetup,
	finishTeardown,
	finishTicket,
} from "./fixtures/finish-world.ts";
import { runnerCli, waitFor } from "./fixtures/util.ts";

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-artifacts-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

describe("a ticket's artifacts (FOX-323)", () => {
	test("an artifact whose path is not in the commit keeps the ticket from being handed in until it is taken off (FOX-323)", async () => {
		const t = await answerTicket();
		for (const [title, path] of [
			["Brass lamp", "assets/lamp.png"],
			["Old lamp", "assets/old.png"],
		])
			await artifactAdd(
				t,
				title,
				path,
				"--image",
				await artifactFile(t, path, RED),
			);
		await rm(await artifactFile(t, "assets/old.png", RED));
		await artifactCommit(t);
		const refused = await artifactHandIn(t);
		assert.notEqual(refused.code, 0, "handed in without the path");
		assert.match(refused.stderr, /"Old lamp" \(assets\/old\.png\)/);
		assert.doesNotMatch(refused.stderr, /Brass lamp/);
		assert.equal(finishTicket(t.a.w, t.id).status, "running");

		const off = await runnerCli(
			t.env,
			"ticket artifact --remove --title".split(" ").concat("Old lamp"),
		);
		assert.equal(off.code, 0, off.stderr);
		const r = await artifactHandIn(t);
		assert.equal(r.code, 0, r.stderr);
	});

	test("another ticket's accepted deletion of one path: that artifact goes from the page, the other stays [FOX-323 AC7]", async () => {
		const t = await artifactDone(async (t) => {
			const lamp = await artifactFile(t, "assets/lamp.png", RED);
			await artifactAdd(t, "Brass lamp", "assets/lamp.png", "--image", lamp);
			const shade = await artifactFile(t, "assets/shade/1.png", GREEN);
			await artifactAdd(t, "Lamp shade", "assets/shade", "--image", shade);
		});
		admin = await artifactPage(t);
		const { page } = admin;
		await artifactCardSays(page, "Brass lamp", "Lamp shade", "assets/shade");

		const { id } = await finishHandIn(
			t.a.w,
			"nova",
			"Drop the shade",
			"assets/shade",
			null,
		);
		await artifactAccept(t, id);
		// The paths are checked in the background after the Accept.
		await waitFor(
			async () => {
				await artifactReload(page, t.id);
				const text = await artifactCard(page).textContent({ timeout: 5000 });
				return !/Lamp shade|assets\/shade/.test(text ?? "");
			},
			"the deleted artifact is no longer shown",
			30_000,
		);
		const card = await artifactCardSays(page, "Brass lamp", "assets/lamp.png");
		assert.equal(await card.locator("img").count(), 1);
		assert.equal(await artifactCount(page, card, RED), 1);
	});
});
