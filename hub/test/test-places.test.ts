import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ALL_CAPS, type RunnerCaps } from "@fox/shared";
import { DailyStore, DailyTimer } from "../src/daily.ts";
import { TestJobs } from "../src/test-jobs.ts";
import { testPlaces } from "../src/test-places.ts";

/** NOVA (the daily test's runner unless told) and Rho; `fox` is switched to the cloud. */
function rows(
	o: {
		online?: string[];
		/** The runners with a cloud task. */
		tasks?: string[];
		caps?: Record<string, RunnerCaps>;
		repoOff?: Record<string, string[]>;
		daily?: boolean;
	} = {},
) {
	const online = o.online ?? ["nova", "rho"];
	const cloud = (repo: string) => repo === "fox";
	const cloudRunner = (repo: string, skip: readonly string[] = []) =>
		cloud(repo)
			? (o.tasks ?? ["rho"]).find(
					(r) => online.includes(r) && !skip.includes(r),
				)
			: undefined;
	const repos = ["fox", "win-app"].map((name) => ({
		name,
		path: `/srv/${name}`,
	}));
	const store = new DailyStore(":memory:");
	if (o.daily !== false) store.setSettings({ runner: "nova", time: "03:30" });
	const takesTests = (r: string) => online.includes(r);
	const timer = new DailyTimer({
		store,
		repos,
		takesTests,
		cloudRunner,
		repoOff: (r) => o.repoOff?.[r] ?? [],
		name: (r) => r.toUpperCase(),
		send: () => true,
	});
	const jobs = new TestJobs({
		order: () => ["nova", "rho"],
		takesTests,
		conn: () => undefined,
		caps: () => o.caps ?? {},
		limits: () => ({}),
		repoOff: () => o.repoOff ?? {},
		cloudRunner,
		grantOf: () => undefined,
		send: () => true,
		finished: () => {},
	});
	const [fox, win] = testPlaces({ repos, cloud, timer, jobs });
	return { fox, win };
}

const both = { runners: [{ id: "nova" }, { id: "rho" }] };

describe("testPlaces (FOX-331)", () => {
	test("a cloud repo's daily test and e2e go to the cloud, its unit and the other repo to runners", () => {
		const cloud = { cloud: "rho", runners: [] };
		assert.deepEqual(rows(), {
			fox: { repo: "fox", cloud: true, daily: cloud, e2e: cloud, unit: both },
			win: {
				repo: "win-app",
				cloud: false,
				daily: { runners: [{ id: "nova" }] },
				e2e: both,
				unit: both,
			},
		});
	});

	test("no online cloud task: the runners that do it instead, and why", () => {
		const { fox, win } = rows({ online: ["nova"] });
		assert.deepEqual(fox.daily.runners, [{ id: "nova" }]);
		assert.match(fox.daily.why ?? "", /no online runner has a cloud task/);
		assert.deepEqual(fox.e2e.runners, [
			{ id: "nova" },
			{ id: "rho", offline: true },
		]);
		assert.match(fox.e2e.why ?? "", /no online runner has a cloud task/);
		assert.equal(fox.unit.why, undefined);
		assert.equal(win.e2e.why, undefined);
	});

	test("nobody can run it: the reason", () => {
		const off = { ...ALL_CAPS, "test-e2e": false };
		const { fox, win } = rows({ tasks: [], caps: { nova: off, rho: off } });
		assert.deepEqual(win.e2e.runners, []);
		assert.match(win.e2e.why ?? "", /^No runner takes e2e tests/);
		assert.match(fox.e2e.why ?? "", /cloud task.*No runner takes e2e tests/);
		assert.deepEqual(win.unit, both);

		const all = { nova: ["win-app"], rho: ["win-app"] };
		const none = rows({ repoOff: all }).win;
		assert.match(none.e2e.why ?? "", /"E2E tests" on handles win-app/);
		assert.equal(none.daily.why, "NOVA does not handle this repo");
	});

	test("every runner offline: tickets' tests wait, the daily test does not run", () => {
		const { win } = rows({ online: [] });
		assert.match(win.unit.why ?? "", /wait until one of them is online/);
		assert.deepEqual(win.daily.runners, []);
		assert.match(win.daily.why ?? "", /^NOVA is offline/);
	});

	test("the daily test was never set up: not run, a cloud repo's neither", () => {
		const { fox, win } = rows({ daily: false });
		for (const r of [fox, win]) assert.match(r.daily.why ?? "", /^Not set up/);
		assert.equal(fox.e2e.cloud, "rho");
	});
});
