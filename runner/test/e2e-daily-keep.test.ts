/**
 * FOX-284: the hub keeps the newest 30 daily records of each repo, whatever
 * other repos add. A real hub, records added through its DailyStore, read
 * through GET /admin/api/daily as the page does.
 */
import assert from "node:assert/strict";
import { afterEach, before, test } from "node:test";
import type { DailyPart, DailyRecord } from "@fox/shared";
import {
	type RrWorld,
	rrApi,
	rrSetup,
	rrTeardown,
	rrWorld,
} from "./fixtures/repo-runners.ts";

before(() => rrSetup("fox-e2e-daily-keep-"));
afterEach(rrTeardown);

const HOUR = 3600_000;
const passed: DailyPart = {
	pass: 5,
	fail: 0,
	skip: 0,
	ok: true,
	failed: [],
	tail: "",
};

/** The ids of `repo`'s records as the hub lists them, newest first. */
async function idsOf(w: RrWorld, repo: string) {
	const r = await rrApi(w, "GET", "/daily");
	assert.equal(r.status, 200, r.text);
	return (r.json.records as DailyRecord[])
		.filter((x) => x.repo === repo)
		.map((x) => x.id);
}

test("a repo has 30 daily records: another repo's new one deletes none of them, and its own 31st only its oldest [FOX-284 AC4]", async () => {
	const w = await rrWorld();
	const base = Date.now() - 40 * 24 * HOUR;
	let n = 0;
	const add = (repo: string) =>
		w.daily.add(
			{
				repo,
				commit: (++n).toString(16).padStart(40, "0"),
				at: new Date(base + n * HOUR).toISOString(),
				unit: passed,
				e2e: passed,
			},
			"nova",
		).id;
	const fox = Array.from({ length: 30 }, () => add("fox")).reverse();
	assert.deepEqual(await idsOf(w, "fox"), fox);

	const other = add("win-app");
	assert.deepEqual(await idsOf(w, "fox"), fox, "all 30 still there");
	assert.deepEqual(await idsOf(w, "win-app"), [other]);

	const newest = add("fox");
	assert.deepEqual(
		await idsOf(w, "fox"),
		[newest, ...fox.slice(0, -1)],
		"only its oldest is gone",
	);
	assert.deepEqual(await idsOf(w, "win-app"), [other], "nor the other repo's");
});
