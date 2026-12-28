/**
 * FOX-283 in headless Chromium: the header bar's Mark / Unmark button and
 * the list's Marked section, which no filter touches. One world
 * (fixtures/marks.ts); each test has its own sessions and paired page.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page } from "playwright";
import { launchBrowser } from "./fixtures/browser.ts";
import { MarkWorld, SHOWN } from "./fixtures/marks.ts";
import { msPick, msSelected, msToggle } from "./fixtures/multi-select.ts";
import { waitFor } from "./fixtures/util.ts";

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
		"Mark on an Idle chat older than the others puts it alone in 「Marked (1)」 at the top and out of Active, the button says Unmark, and its activity and claude stay as they were [FOX-283 AC1]",
		async (page) => {
			const old = await w.idle("an older idle chat");
			await w.aged(old, 120);
			const newer = await w.idle("a newer idle chat");
			await w.aged(newer, 10);
			const done = await w.ended("a newer ended chat", { minutesAgo: 30 });
			await w.showList(page);
			await w.showsSections(
				page,
				[
					["Active (2)", [newer, old]],
					["Ended (1)", [done]],
				],
				"nothing marked: no Marked section",
			);
			const before = await w.info(old);
			await w.mark(page, old);
			await w.showsSections(
				page,
				[
					["Marked (1)", [old]],
					["Active (1)", [newer]],
					["Ended (1)", [done]],
				],
				"marked: on top, nowhere else",
			);
			const now = await w.info(old);
			assert.equal(now.lastActivity, before.lastActivity, "no new activity");
			assert.equal(now.running, true, "its claude is still there");
			assert.notEqual(now.archived, true, "not archived");
		},
	);

	btest(
		"marked Running, Ended and Archived chats are all in Marked, on top, newest activity first and nowhere else, with State unset, Needs answer only and Archived only [FOX-283 AC2]",
		async (page) => {
			const running = await w.busy("a running chat");
			await w.aged(running, 30);
			const ended = await w.ended("an ended chat", { minutesAgo: 60 });
			const archived = await w.ended("an archived chat", {
				minutesAgo: 5,
				archivedMinutesAgo: 1,
			});
			// Not marked, one for each filter, all newer than the marked ones.
			const asking = await w.idle("a chat that asks");
			await w.sendInto(asking, "ASK", "waiting");
			const plainEnded = await w.ended("another ended chat", { minutesAgo: 3 });
			const plainArchived = await w.ended("another archived chat", {
				minutesAgo: 3,
				archivedMinutesAgo: 1,
			});
			await w.showList(page);
			const state = w.stateFilter(page);
			await w.mark(page, running);
			await w.mark(page, ended);
			await msToggle(state, "Archived");
			await w.mark(page, archived);
			await msToggle(state, "Archived");
			const marked: [string, string[]] = [
				"Marked (3)",
				[archived, running, ended],
			];

			assert.deepEqual(await msSelected(state), []);
			await w.showsSections(
				page,
				[marked, ["Active (1)", [asking]], ["Ended (1)", [plainEnded]]],
				"State unset",
			);
			assert.equal((await w.info(archived)).archived, true, "still archived");
			await msToggle(state, "Needs answer");
			assert.deepEqual(await msSelected(state), ["Needs answer"]);
			await w.showsSections(
				page,
				[marked, ["Active (1)", [asking]]],
				"Needs answer only",
			);
			// Archived is exclusive: it drops Needs answer.
			await msToggle(state, "Archived");
			assert.deepEqual(await msSelected(state), ["Archived"]);
			await w.showsSections(
				page,
				[marked, ["Archived (1)", [plainArchived]]],
				"Archived only",
			);
		},
	);

	btest(
		"a marked plain chat of one repo stays in Marked with the repo filter on another and Kind on planner; every other chat that does not match is hidden [FOX-283 AC3]",
		async (page) => {
			const a = w.listedRepo("fox");
			const b = w.listedRepo("other-repo");
			const kept = await w.ended("the marked chat", { cwd: a });
			await w.ended("plain, first repo", { cwd: a });
			await w.ended("plain, second repo", { cwd: b });
			await w.ended("planner, first repo", { cwd: a, planner: true });
			const match = await w.ended("planner, second repo", {
				cwd: b,
				planner: true,
			});
			await w.showList(page);
			await w.mark(page, kept);
			const list = w.list(page);
			await list.getByLabel("repo").selectOption({ label: "other-repo" });
			await list.getByLabel("Kind").selectOption({ label: "planner" });
			await w.showsSections(
				page,
				[
					["Marked (1)", [kept]],
					["Ended (1)", [match]],
				],
				"only the marked chat and the one that matches",
			);
		},
	);

	btest(
		"Unmark puts a chat back in its own section and under the filters again; the Marked section goes with the last marked chat [FOX-283 AC4]",
		async (page) => {
			const live = await w.idle("an idle chat");
			const done = await w.ended("an ended chat");
			await w.showList(page);
			await w.mark(page, live);
			await w.mark(page, done);
			await w.showsSections(
				page,
				[["Marked (2)", [live, done]]],
				"both marked",
			);
			await w.unmark(page, live);
			await w.showsSections(
				page,
				[
					["Marked (1)", [done]],
					["Active (1)", [live]],
				],
				"the idle one back in Active",
			);
			await w.unmark(page, done);
			await w.showsSections(
				page,
				[
					["Active (1)", [live]],
					["Ended (1)", [done]],
				],
				"no Marked section left",
			);
			await msPick(w.stateFilter(page), "Idle");
			await w.showsSections(
				page,
				[["Active (1)", [live]]],
				"the ended one is filtered again",
			);
		},
	);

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

	btest(
		"a marked manager has its workers with it in Marked: the running one right under it, the ended one folded into a line that opens, one archived alone not shown; an open worker has no Mark button [FOX-283 AC8]",
		async (page) => {
			const manager = await w.idle("a manager", { manager: true });
			const running = await w.ended("the running worker", { parent: manager });
			// A message resumes it: its claude is there, mid-turn.
			await w.sendInto(running, "SLEEP 600000", "busy");
			const done = await w.ended("the ended worker", { parent: manager });
			const archived = await w.ended("the archived worker", {
				parent: manager,
				archivedMinutesAgo: 1,
			});
			const other = await w.idle("another chat");
			await w.showList(page);
			await w.mark(page, manager);
			await w.showsSections(
				page,
				[
					["Marked (3)", [manager, running]],
					["Active (1)", [other]],
				],
				"the running worker right under its manager",
			);
			const fold = w.section(page, "Marked").locator("button.more-workers");
			assert.equal(await fold.textContent(), "Show 1 ended worker");
			await fold.click();
			await w.showsSections(
				page,
				[
					["Marked (3)", [manager, running, done]],
					["Active (1)", [other]],
				],
				"unfolded",
			);
			assert.equal(await w.row(page, archived).count(), 0);
			for (const [id, title] of [
				[running, "the running worker"],
				[done, "the ended worker"],
			]) {
				await w.open(page, id);
				await w
					.chat(page)
					.locator(".chat-head strong")
					.filter({ hasText: title })
					.waitFor(SHOWN);
				for (const name of ["Mark", "Unmark"])
					assert.equal(
						await w.headButton(page, name).count(),
						0,
						`${title}: no ${name} button`,
					);
			}
		},
	);

	btest(
		"a worker archived with its marked manager stays under it when the manager alone comes back, and when it is archived again [FOX-283 AC8]",
		async (page) => {
			const manager = await w.ended("a manager");
			const worker = await w.ended("its worker", { parent: manager });
			await w.archive(manager);
			await w.showList(page);
			await msToggle(w.stateFilter(page), "Archived");
			await w.mark(page, manager);
			const fold = w.section(page, "Marked").locator("button.more-workers");
			await fold.waitFor(SHOWN);
			await fold.click();
			const want: [string, string[]][] = [["Marked (2)", [manager, worker]]];
			await w.showsSections(page, want, "archived together");
			await w.sendInto(manager, "SLEEP 1500", "busy");
			assert.notEqual((await w.info(manager)).archived, true);
			await w.showsSections(page, want, "only the manager is back");
			await waitFor(
				async () => !(await w.info(manager)).busy,
				"the manager's turn is over",
			);
			await w.archive(manager);
			assert.equal((await w.info(manager)).archived, true);
			await w.showsSections(page, want, "the manager archived again");
		},
	);
});
