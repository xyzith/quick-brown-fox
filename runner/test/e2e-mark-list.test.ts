/**
 * FOX-283 in headless Chromium: Archive all… leaves marked chats alone.
 * One world (fixtures/marks.ts).
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page } from "playwright";
import { launchBrowser } from "./fixtures/browser.ts";
import { MarkWorld, SHOWN } from "./fixtures/marks.ts";

let w: MarkWorld;

before(async () => {
	w = await MarkWorld.start();
});
afterEach(() => w.reset());
after(() => w?.stop());

const btest = (name: string, fn: (page: Page) => Promise<void>) =>
	test(name, async () => {
		await launchBrowser();
		const { page, errors } = await w.pairedBrowser("Playwright marks");
		await fn(page);
		assert.deepEqual(errors, []);
	});

describe("marked chats stay on top of the list (FOX-283)", () => {
	btest(
		"Archive all… in Ended counts and archives only the chat that is not marked [FOX-283 AC6]",
		async (page) => {
			const kept = await w.ended("the marked chat", { minutesAgo: 20 });
			const other = await w.ended("the other chat", { minutesAgo: 10 });
			await w.showList(page);
			await w.mark(page, kept);
			const ended = w.section(page, "Ended");
			await ended
				.getByRole("button", { name: "Archive all…", exact: true })
				.click(SHOWN);
			await ended
				.getByRole("button", { name: "Archive 1", exact: true })
				.click(SHOWN);
			await w.showsSections(
				page,
				[["Marked (1)", [kept]]],
				"only the marked chat is left",
			);
			assert.equal((await w.info(other)).archived, true);
			assert.notEqual((await w.info(kept)).archived, true);
		},
	);
});
