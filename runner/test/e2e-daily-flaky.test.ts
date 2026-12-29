/**
 * FOX-284 end to end, the Daily tests tab: Make draft on files that passed
 * only when run again. Real daily runs of generated e2e files, the page in
 * Chromium. World and every assumed wording: `fixtures/daily-flaky.ts`.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	flakyDay,
	flakyFileName,
	flakyMessage,
	flakyOpened,
	flakyRow,
	flakyToday,
} from "./fixtures/daily-flaky.ts";
import { rrSetup, rrTeardown } from "./fixtures/repo-runners.ts";
import { button, plannerLinked } from "./fixtures/tickets-ui.ts";
import { weeklySession, weeklyWorld } from "./fixtures/weekly-check.ts";

before(() => rrSetup("fox-e2e-daily-flaky-", { web: true }));
afterEach(rrTeardown);
after(closeBrowser);

const AMBER = { name: "amber", flaky: true };
const STEADY = { name: "steady" };

describe("Daily tests: flaky files (FOX-284)", () => {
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
		const { first } = await weeklySession(w, await plannerLinked(row));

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
