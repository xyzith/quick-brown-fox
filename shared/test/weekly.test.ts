import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	badWeeklySettings,
	checkWeeklyConfig,
	generateSigningKey,
	importPublicKey,
	isWeeklyConfig,
	nextWeeklyAt,
	parseHubToRunnerFrame,
	signWeeklyConfig,
} from "../src/index.ts";

const S = { runner: "nova", day: 0, time: "03:00", repos: ["fox"] };

describe("weekly check settings (FOX-261)", () => {
	test("badWeeklySettings: good settings pass; each bad field is named", () => {
		assert.equal(badWeeklySettings(S), undefined);
		for (const [change, why] of [
			[{ runner: "" }, /Runner/],
			[{ day: 7 }, /Day/],
			[{ day: 1.5 }, /Day/],
			[{ time: "24:00" }, /Time/],
			[{ time: "3:00" }, /Time/],
			[{ repos: [] }, /at least one repo/],
			[{ repos: ["fox", "fox"] }, /once/],
			[{ repos: ["../x"] }, /Repo/],
		] as const)
			assert.match(badWeeklySettings({ ...S, ...change }) ?? "", why);
		assert.ok(badWeeklySettings(null));
	});

	test("checkWeeklyConfig: only settings as signed, by a device it knows", async () => {
		const key = await generateSigningKey();
		const pub = await importPublicKey(key.pub);
		const lookup = (kid: string) => (kid === key.kid ? pub : undefined);
		const config = await signWeeklyConfig(key, S);
		assert.ok(isWeeklyConfig(config));
		assert.deepEqual(await checkWeeklyConfig(config, lookup), {
			ok: true,
			settings: { v: 1, ...S },
		});
		const refused = async (grant: unknown, why: RegExp, know = lookup) => {
			const r = await checkWeeklyConfig(grant, know);
			assert.match(r.ok ? "(accepted)" : r.error, why);
		};
		const { sig: _, ...unsigned } = config;
		await refused(unsigned, /not signed/);
		await refused(undefined, /not signed/);
		await refused(config, /not paired/, () => undefined);
		for (const change of [
			{ repos: ["fox", "other-repo"] },
			{ runner: "rho" },
			{ day: 1 },
			{ time: "04:00" },
		])
			await refused(
				{ ...config, body: { ...config.body, ...change } },
				/do not match their signature/,
			);
		await refused({ ...config, type: "repo.config" }, /malformed/);
	});

	test("nextWeeklyAt: strictly after now, on that weekday at that local time", () => {
		const at = (d: number, h: number, m = 0) =>
			new Date(2026, 11, d, h, m).getTime();
		// 2026-12-06 is a Sunday.
		assert.equal(nextWeeklyAt(0, "03:00", at(6, 2, 59)), at(6, 3));
		assert.equal(nextWeeklyAt(0, "03:00", at(6, 3)), at(13, 3));
		assert.equal(nextWeeklyAt(0, "03:00", at(7, 0)), at(13, 3));
		assert.equal(nextWeeklyAt(6, "23:30", at(6, 12)), at(12, 23, 30));
	});

	test("the weekly frame reaches the runner with its settings unread", () => {
		const f = { t: "weekly", repo: "fox", config: { any: "thing" } };
		assert.deepEqual(parseHubToRunnerFrame(JSON.stringify(f)), f);
		assert.equal(
			parseHubToRunnerFrame(JSON.stringify({ t: "weekly", config: {} })),
			undefined,
		);
	});
});
