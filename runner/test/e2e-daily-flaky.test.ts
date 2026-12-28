/**
 * FOX-284 end to end, the Daily tests tab: files that passed only when run
 * again, how often each did lately, how long each took, and Make draft on
 * them. Real daily runs of generated e2e files, the page in headless
 * Chromium. World and every assumed wording: `fixtures/daily-flaky.ts`.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import { chatOpened } from "./fixtures/concepts.ts";
import {
	type FlakyFile,
	flakyCounts,
	flakyDay,
	flakyFileName,
	flakyMessage,
	flakyOpened,
	flakyRow,
	flakySeconds,
	flakyToday,
	flakyTotal,
} from "./fixtures/daily-flaky.ts";
import { rrSetup, rrTeardown } from "./fixtures/repo-runners.ts";
import { button } from "./fixtures/tickets-ui.ts";
import { WK_DAY, weeklySession, weeklyWorld } from "./fixtures/weekly-check.ts";

before(() => rrSetup("fox-e2e-daily-flaky-", { web: true }));
afterEach(rrTeardown);
after(closeBrowser);

const AMBER = { name: "amber", flaky: true };
const STEADY = { name: "steady" };

describe("Daily tests: flaky files and times (FOX-284)", () => {
	test("all passed, one e2e file only when run again: the repo's row says All passed and 1 flaky, and opened it names the file and its first failure; a repo whose script reports neither shows neither [FOX-284 AC1]", async () => {
		const { w, page } = await weeklyWorld();
		await flakyDay(w, flakyToday(), [AMBER, STEADY]);

		const row = await flakyRow(page, "fox");
		const line = await row.locator("summary").first().innerText();
		assert.match(line, /All passed/);
		assert.match(line, /\b1 flaky\b/i, "marked on the closed row");
		const shown = await flakyOpened(row);
		assert.ok(shown.includes(flakyFileName("amber")), shown);
		assert.ok(shown.includes(flakyMessage("amber")), shown);

		const other = await flakyOpened(await flakyRow(page, "win-app"));
		assert.match(other, /All passed/);
		assert.doesNotMatch(other, /flaky|slowest|\btotal\b/i);
	});

	test("one file flaky on 3 days of the last 14 and another on 1, both on an older day too: opened, the row lists them with 3 and 1, most first [FOX-284 AC2]", async () => {
		const { w, page } = await weeklyWorld();
		const zebra = { name: "zebra", flaky: true };
		const today = flakyToday();
		// Neither the names' order nor the first or last seen gives "most first".
		for (const [ago, files] of [
			[15, [AMBER, zebra]],
			[13, [AMBER, zebra]],
			[6, [{ name: "amber" }, zebra]],
			[0, [{ name: "amber" }, zebra]],
		] as const)
			await flakyDay(w, today - ago * WK_DAY, [...files]);

		const row = await flakyRow(page, "fox");
		const shown = await flakyOpened(row);
		const counts = await flakyCounts(row, ["amber", "zebra"]);
		const all = JSON.stringify(counts);
		const at = (name: string, value: number) =>
			counts.findIndex((c) => c.name === name && c.value === value);
		assert.ok(at("zebra", 3) >= 0, `zebra 3 in ${all}: ${shown}`);
		assert.ok(at("amber", 1) >= 0, `amber 1 in ${all}: ${shown}`);
		assert.ok(at("zebra", 3) < at("amber", 1), `most first: ${all}`);
		assert.equal(at("zebra", 4), -1, `the older day does not count: ${all}`);
		assert.equal(at("amber", 2), -1, `the older day does not count: ${all}`);
	});

	test("twelve e2e files ran: opened, the row shows the e2e total time and the ten slowest files with their seconds, slowest first, both runs of a flaky one counted [FOX-284 AC3]", async () => {
		const { w, page } = await weeklyWorld();
		// Slowest first. The flaky one leads only with both of its runs counted.
		const files: FlakyFile[] = [
			{ name: "opal", flaky: true, ms: 2600 },
			...[
				...["mango", "birch", "tulip", "cedar", "wheat", "daisy"],
				...["raven", "coral", "quail", "acorn", "nylon"],
			].map((name, i) => ({ name, ms: 4000 - i * 400 })),
		];
		const took = ({ ms = 0, flaky }: FlakyFile) =>
			((flaky ? 2 : 1) * ms) / 1000;
		const start = performance.now();
		await flakyDay(w, flakyToday(), files);
		const wall = (performance.now() - start) / 1000;

		const row = await flakyRow(page, "fox");
		const shown = await flakyOpened(row);
		const times = await flakySeconds(
			row,
			files.map((f) => f.name),
		);
		assert.deepEqual(
			times.map((t) => t.name),
			files.slice(0, 10).map((f) => f.name),
			`the ten slowest in order: ${shown}`,
		);
		// Whole seconds would do: hence the room for rounding.
		for (const [i, t] of times.entries()) {
			assert.ok(
				t.value >= took(files[i]) - 0.6 && t.value < wall,
				`${t.name} took ${took(files[i])} s or a little more: ${t.value}`,
			);
			assert.ok(i === 0 || t.value <= times[i - 1].value, "slowest first");
		}
		const total = flakyTotal(shown);
		const least = files.reduce((sum, f) => sum + took(f), 0);
		assert.ok(
			total >= least - 0.6 && total <= wall + 0.6,
			`the total, ${least} to ${wall} s: ${total}`,
		);
	});

	test("Make draft on an all-passed record with a flaky file: the planner's first message names the file and its first failure, asks for three separate experiments (alone many times, under CPU load, with a delay injected), and says passing under low load does not make it a load problem [FOX-284 AC5]", async () => {
		const { w, page } = await weeklyWorld();
		await flakyDay(w, flakyToday(), [AMBER, STEADY]);
		const row = await flakyRow(page, "fox");
		await flakyOpened(row);
		const make = button(row, "Make draft");
		await make.waitFor({ state: "visible", timeout: 5000 }).catch(() => {
			throw new Error("no Make draft button on the flaky record's row");
		});
		await make.click();
		const { first } = await weeklySession(w, await chatOpened(page));

		assert.ok(first.includes(flakyFileName("amber")), first);
		assert.ok(first.includes(flakyMessage("amber")), first);
		assert.doesNotMatch(first, /main (failed|did not run)/, "it passed");
		const says = (what: string, ...res: RegExp[]) => {
			for (const re of res) assert.match(first, re, what);
		};
		says(
			"separate experiments",
			/\bseparate(ly)?\b|\bone (at a time|by one)\b/i,
		);
		says(
			"alone, many times",
			/\b(alone|by itself|in isolation)\b/i,
			/\b(repeated(ly)?|many times|several times|\d+ times)\b/i,
		);
		says(
			"under CPU load",
			/\bCPU\b[^.\n]{0,40}\bload\b|\bload\b[^.\n]{0,40}\bCPU\b/i,
		);
		says(
			"a delay injected",
			/\b(inject|insert|add)\w*\b[^.\n]{0,60}\bdelays?\b|\bdelays?\b[^.\n]{0,60}\b(inject|insert|add)/i,
			/\brace\b/i,
		);
		says(
			"passing under low load settles nothing",
			/\b(low|light|little|no|without)\b[^.\n]{0,20}\bload\b[^.\n]{0,120}\b(only|not|never|alone)\b/i,
			/\b(timing|time-dependent)\b/i,
		);
	});
});
