import assert from "node:assert/strict";
import { test } from "node:test";
import { label, ordered } from "../web/src/quota-text.ts";

test("ordered: 5h, 7d, son, opus first, then the rest by name (#43)", () => {
	const w = { utilization: 0, resetsAt: 0 };
	assert.deepEqual(
		ordered({
			zz: w,
			seven_day_opus: w,
			aa: w,
			seven_day: w,
			five_hour: w,
			seven_day_sonnet: w,
		}).map(([n]) => n),
		[
			"five_hour",
			"seven_day",
			"seven_day_sonnet",
			"seven_day_opus",
			"aa",
			"zz",
		],
	);
});

test("label: known windows get short names, others (prototype keys too) their own (#43)", () => {
	assert.equal(label("five_hour"), "5h");
	assert.equal(label("seven_day_opus"), "opus");
	assert.equal(label("seven_day_oauth_apps"), "seven_day_oauth_apps");
	assert.equal(label("constructor"), "constructor");
});
