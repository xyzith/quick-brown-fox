/**
 * FOX-283: a mark is the runner's: another paired browser sees it, also
 * after the runner restarted, and the cleanup of archived sessions (FOX-108)
 * keeps what is marked. One world (fixtures/marks.ts); marks are set on the
 * page.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, afterEach, before, describe, test } from "node:test";
import { launchBrowser } from "./fixtures/browser.ts";
import { MarkWorld, SHOWN } from "./fixtures/marks.ts";
import { msToggle } from "./fixtures/multi-select.ts";
import { waitFor } from "./fixtures/util.ts";

const DAY = 24 * 60; // minutes

let w: MarkWorld;

before(async () => {
	w = await MarkWorld.start();
});
afterEach(() => w.reset());
after(() => w?.stop());

describe("a mark is kept by the runner (FOX-283)", () => {
	test("a chat marked in one browser is in Marked in another paired browser once the runner has restarted [FOX-283 AC5]", async () => {
		await launchBrowser();
		const first = await w.pairedBrowser("Playwright phone");
		const second = await w.pairedBrowser("Playwright desktop");
		const kept = await w.ended("the marked chat", { minutesAgo: 90 });
		const other = await w.ended("another chat", { minutesAgo: 10 });
		await w.showList(first.page);
		await w.mark(first.page, kept);
		await w.restartRunner();
		await second.page.reload();
		await second.page.locator("nav.tabs").waitFor({ state: "visible" });
		await w.showList(second.page);
		await w.showsSections(
			second.page,
			[
				["Marked (1)", [kept]],
				["Ended (1)", [other]],
			],
			"the other browser's list",
		);
		await w.open(second.page, kept);
		await w.headButton(second.page, "Unmark").waitFor(SHOWN);
	});

	test("of two archived chats past the retention days the cleanup deletes the one not marked and keeps the marked one, its worker and their worktrees; once unmarked they go too [FOX-283 AC7]", async () => {
		await launchBrowser();
		const { page, errors } = await w.pairedBrowser("Playwright cleanup");
		const expired = {
			minutesAgo: 41 * DAY,
			archivedMinutesAgo: 40 * DAY,
			worktree: true,
		};
		const kept = await w.ended("the marked chat", expired);
		const worker = await w.ended("its worker", { ...expired, parent: kept });
		const other = await w.ended("the other chat", expired);
		await w.showList(page);
		await msToggle(w.stateFilter(page), "Archived");
		await w.mark(page, kept);

		const gone = (id: string) =>
			waitFor(
				() => !existsSync(w.sessionDir(id)) && !existsSync(w.worktreeDir(id)),
				`${id} and its worktree deleted`,
				10_000,
			);
		await w.cleanUp(30);
		await gone(other);
		// Cleanups run one at a time: when the next one has deleted this
		// session, the first is over.
		const later = await w.ended("one more", expired);
		await w.cleanUp(30);
		await gone(later);
		for (const id of [kept, worker]) {
			assert.ok(existsSync(w.sessionDir(id)), `${id}: session dir kept`);
			assert.ok(existsSync(w.worktreeDir(id)), `${id}: worktree kept`);
		}

		await w.unmark(page, kept);
		await w.cleanUp(30);
		await gone(kept);
		await gone(worker);
		assert.deepEqual(errors, []);
	});
});
