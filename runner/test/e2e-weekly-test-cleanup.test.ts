/**
 * FOX-284: the weekly check also looks for tests to delete or merge. What
 * its session is told (system prompt and first message) when the timer
 * opens it. World: `fixtures/weekly-check.ts`.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import { rrSetup, rrTeardown } from "./fixtures/repo-runners.ts";
import {
	weeklyOpened,
	weeklyPass,
	weeklySession,
	weeklySet,
	weeklySoon,
	weeklyWorld,
} from "./fixtures/weekly-check.ts";

before(() => rrSetup("fox-e2e-weekly-tests-", { web: true }));
afterEach(rrTeardown);
after(closeBrowser);

test("the weekly check starts: its session is told to look for duplicate tests and one-off tests whose task is over too, and to list in the draft each test to delete with the test that still protects the behaviour or why it is no longer needed [FOX-284 AC6]", async () => {
	const x = await weeklyWorld();
	const at = weeklySoon(x.w);
	await weeklySet(x.page, at, ["fox"]);
	weeklyPass(x.w, at);
	const { argv, first } = await weeklySession(
		x.w,
		await weeklyOpened(x, "fox"),
	);
	const system = argv[argv.indexOf("--append-system-prompt") + 1];
	const told = `${system}\n${first}`;
	const says = (what: string, re: RegExp) =>
		assert.ok(re.test(told), `${what} (${re}) in: ${told}`);

	says(
		"duplicate tests",
		/\bduplicated?( \w+){0,2} tests?\b|\btests?\b[^.\n]{0,80}\b(same (thing|behaviou?r)|duplicat)/i,
	);
	says(
		"one-off tests",
		/\bone-(off|time)\b[^.\n]{0,60}\btests?\b|\btests?\b[^.\n]{0,60}\bone-(off|time)\b/i,
	);
	says(
		"whose task is over",
		/\b(task|job|work|purpose|migration)\b[^.\n]{0,40}\b(over|done|finished|ended|complete)\b/i,
	);
	says(
		"each test to delete is listed",
		/\b(list|name)\b[^.\n]{0,60}\b(each|every)\b[^.\n]{0,40}\btests?\b|\b(each|every)\b[^.\n]{0,20}\btests?\b[^.\n]{0,60}\b(delet|remov)/i,
	);
	says(
		"with the test that still protects the behaviour",
		/\btests?\b[^.\n]{0,60}\b(still|keeps?|goes on|continues?)\b[^.\n]{0,20}\b(protect|cover|guard|prov|check)/i,
	);
	says(
		"or why it is no longer needed",
		/\b(why|reason)\b[^.\n]{0,60}\b(no longer|not)\b[^.\n]{0,20}\bneeded\b/i,
	);
	says("still one draft at most", /\bat most one draft\b/i);
});
