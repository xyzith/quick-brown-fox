/**
 * FOX-261 end to end, the settings and the start of the weekly check: the
 * owner signs day, time and repos once on the Daily tests tab; at that time
 * the runner, after checking the signature itself, opens one planner per
 * ticked repo; turned off, none. Results: `e2e-weekly-check-results.test.ts`.
 * World, page and every assumed name: `fixtures/weekly-check.ts`.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import { rrSetup, rrStop, rrTeardown } from "./fixtures/repo-runners.ts";
import { button } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";
import {
	type WeeklyFrame,
	WK_DAY,
	WK_MINUTE,
	WK_WEEK,
	weeklyByStranger,
	weeklyClose,
	weeklyDay,
	weeklyFormIs,
	weeklyGrant,
	weeklyMoveTo,
	weeklyNextAt,
	weeklyNextIs,
	weeklyNoNext,
	weeklyNone,
	weeklyNow,
	weeklyOffButton,
	weeklyOpen,
	weeklyOpened,
	weeklyPass,
	weeklyReload,
	weeklyRowIs,
	weeklyRunnerUp,
	weeklySave,
	weeklySaves,
	weeklySession,
	weeklySet,
	weeklySignedByPage,
	weeklySoon,
	weeklyTap,
	weeklyTime,
	weeklyUnsigned,
	weeklyWidened,
	weeklyWorld,
} from "./fixtures/weekly-check.ts";

before(() => rrSetup("fox-e2e-weekly-", { web: true }));
afterEach(rrTeardown);
after(closeBrowser);

describe("Weekly check: settings and start (FOX-261)", () => {
	test("never saved: Sunday 03:00, no repo ticked, no next run, and nothing opens on Sunday at 03:00 [FOX-261 AC1]", async () => {
		const x = await weeklyWorld();
		const s = await weeklyOpen(x.page);
		await weeklyFormIs(s, { day: "Sunday", time: "03:00", repos: [] });
		await weeklyNoNext(x.page);
		assert.equal(await weeklyOffButton(s).count(), 0, "nothing to turn off");
		const tap = weeklyTap(x.w);
		weeklyPass(x.w, weeklyNextAt("Sunday", "03:00", weeklyNow(x.w)));
		await weeklyNone(x, "fox", [], "never saved");
		await weeklyNone(x, "win-app", [], "never saved");
		assert.deepEqual(tap.seen, []);
	});

	test("day, time and repos saved: signed by this browser, and after a reload the page shows the same settings and the next run; the runner is later sent that same signed copy [FOX-261 AC1]", async () => {
		const x = await weeklyWorld();
		const saves = weeklySaves(x.page);
		const form = { day: "Wednesday", time: "04:35", repos: ["fox"] };
		const at = weeklyNextAt(form.day, form.time, weeklyNow(x.w));
		await weeklySave(x.page, form);
		await weeklyNextIs(x.page, at);
		assert.equal(saves.length, 1, "one signed save");
		await weeklySignedByPage(x.w, saves[0]);
		const body = JSON.stringify(saves[0].body);
		assert.match(body, /"fox"/, "the ticked repo is signed");
		assert.match(body, /04:35/, "the time is signed");
		assert.doesNotMatch(body, /win-app/, "the unticked repo is not");

		await weeklyFormIs(await weeklyReload(x.page), form);
		await weeklyNextIs(x.page, at);

		const tap = weeklyTap(x.w);
		weeklyPass(x.w, at);
		await waitFor(() => tap.seen.length > 0, "the check asked for", 10_000);
		assert.deepEqual(weeklyGrant(tap.seen[0]), saves[0], "stored as signed");
		// Teardown only ends the claudes it finds: not one still being started.
		await weeklyOpened(x, "fox");
	});

	test("the tab's first load of the runners fails: the next one still puts the saved runner in the form, not the first of the list [FOX-261 AC1]", async () => {
		const { w, page } = await weeklyWorld();
		const at = weeklySoon(w);
		await weeklySet(page, at, ["fox"]);
		const runner = (await weeklyOpen(page)).getByLabel("Runner", {
			exact: true,
		});
		await runner.selectOption({ label: "Rho" });
		const saves = weeklySaves(page);
		await button(await weeklyOpen(page), "Save").click();
		await waitFor(() => saves.length === 1, "saved for Rho");
		const daily = (u: URL) => u.pathname === "/admin/api/daily";
		await page.route(daily, (r) => r.fulfill({ status: 500, body: "{}" }));
		await weeklyFormIs(await weeklyReload(page), {
			day: weeklyDay(at),
			time: weeklyTime(at),
			repos: ["fox"],
		});
		assert.equal(await runner.locator("option").count(), 0, "no runners yet");
		await page.unroute(daily);
		await weeklyOpen(page);
		await runner.locator("option").first().waitFor({ state: "attached" });
		assert.equal(
			await runner.evaluate(
				(e) => (e as HTMLSelectElement).selectedOptions[0]?.label,
			),
			"Rho",
		);
	});

	test("the time comes with no page open: each ticked repo gets one planner and an unticked one none; the first message asks about existing tickets first, then duplicated abstractions, oversized files and dead code; the same again a week later [FOX-261 AC2]", async () => {
		const x = await weeklyWorld();
		const at = weeklySoon(x.w);
		await weeklySet(x.page, at, ["fox"]);
		await x.page.context().close();
		weeklyMoveTo(x.w, at - WK_MINUTE);
		await weeklyNone(x, "fox", [], "a minute early");

		weeklyPass(x.w, at);
		const sid = await weeklyOpened(x, "fox");
		const { first } = await weeklySession(x.w, sid);
		assert.match(first, /duplicat\w+ (abstraction|code|helper|logic)/i);
		assert.match(first, /(large|big|oversized|long) (source )?files?/i);
		assert.match(first, /dead code/i);
		const tickets = first.search(/\btickets?\b/i);
		assert.ok(tickets >= 0, `existing tickets in: ${first}`);
		assert.ok(
			tickets < first.search(/dead code/i),
			`tickets are looked at before the code: ${first}`,
		);
		await weeklyNone(x, "fox", [sid], "one session only");
		await weeklyNone(x, "win-app", [], "not ticked");

		await weeklyClose(x.d, sid);
		weeklyPass(x.w, at + WK_WEEK);
		const next = await weeklyOpened(x, "fox", [sid]);
		await weeklyNone(x, "fox", [sid, next], "one more a week later");
	});

	test("both repos ticked: each gets one planner of its own [FOX-261 AC2]", async () => {
		const x = await weeklyWorld();
		const at = weeklySoon(x.w);
		await weeklySet(x.page, at, ["fox", "win-app"]);
		weeklyPass(x.w, at);
		const a = await weeklyOpened(x, "fox");
		const b = await weeklyOpened(x, "win-app");
		await weeklyNone(x, "fox", [a], "one each");
		await weeklyNone(x, "win-app", [b], "one each");
	});

	test("the hub asks again within the week, at once, two days later and after a runner restart: the runner itself opens nothing, and nothing for a repo that is not in the signed list [FOX-261 AC2]", async () => {
		const x = await weeklyWorld();
		const at = weeklySoon(x.w);
		await weeklySet(x.page, at, ["fox"]);
		const tap = weeklyTap(x.w);
		weeklyPass(x.w, at);
		const sid = await weeklyOpened(x, "fox");
		await weeklyClose(x.d, sid);
		assert.equal(tap.seen.length, 1, "asked once");
		const [ask] = tap.seen;

		tap.send(ask);
		await weeklyNone(x, "fox", [sid], "asked again at once");
		tap.send({ ...ask, repo: "win-app" });
		await weeklyNone(x, "win-app", [], "a repo that was not signed for");
		weeklyMoveTo(x.w, at + 2 * WK_DAY);
		tap.send(ask);
		await weeklyNone(x, "fox", [sid], "two days later");
		await rrStop(x.w, "nova");
		await weeklyRunnerUp(x.w);
		await waitFor(() => x.d.isOnline("nova"), "device sees NOVA again");
		tap.send(ask);
		await weeklyNone(x, "fox", [sid], "after a restart");

		// The limit is a week, not for good.
		weeklyPass(x.w, at + WK_WEEK);
		await weeklyOpened(x, "fox", [sid]);
	});

	const refusals: [
		string,
		(f: WeeklyFrame) => WeeklyFrame | Promise<WeeklyFrame>,
		RegExp,
	][] = [
		["are not signed", weeklyUnsigned, /not signed|unsigned|no signature/i],
		[
			"are signed by a device not paired with the runner",
			weeklyByStranger,
			/device|not paired/i,
		],
		[
			"do not match their signature",
			weeklyWidened,
			/signature|do(es)? not match|changed/i,
		],
	];
	for (const [what, alter, reason] of refusals)
		test(`the settings the runner gets ${what}: it opens no session and the page shows why [FOX-261 AC3]`, async () => {
			const x = await weeklyWorld();
			const at = weeklySoon(x.w);
			await weeklySet(x.page, at, ["fox"]);
			const tap = weeklyTap(x.w, alter);
			weeklyPass(x.w, at);
			await waitFor(() => tap.seen.length > 0, "the check asked for", 10_000);
			await weeklyRowIs(x.page, "fox", /did not run/i);
			await weeklyRowIs(x.page, "fox", reason);
			await weeklyNone(x, "fox", [], "refused");
			await weeklyNone(x, "win-app", [], "refused");
		});

	test("it ran once, then the owner turns it off: the page says so after a reload too, and at the next time nothing opens [FOX-261 AC8]", async () => {
		const x = await weeklyWorld();
		const at = weeklySoon(x.w);
		await weeklySet(x.page, at, ["fox"]);
		weeklyPass(x.w, at);
		const sid = await weeklyOpened(x, "fox");
		await weeklyClose(x.d, sid);
		await weeklyNextIs(x.page, at + WK_WEEK);

		const off = weeklyOffButton(await weeklyOpen(x.page));
		await off.click({ timeout: 10_000 });
		await off.waitFor({ state: "hidden", timeout: 10_000 });
		await weeklyReload(x.page);
		await weeklyNoNext(x.page);
		const tap = weeklyTap(x.w);
		weeklyPass(x.w, at + WK_WEEK);
		await weeklyNone(x, "fox", [sid], "turned off");
		assert.deepEqual(tap.seen, [], "the runner is not even asked");
	});
});
