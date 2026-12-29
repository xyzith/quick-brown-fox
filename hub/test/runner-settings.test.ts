import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import {
	DEFAULT_STOP_THRESHOLDS,
	generateSigningKey,
	type RunnerSettings,
} from "@fox/shared";
import { Relay } from "../src/relay.ts";
import { RunnerError, RunnerStore } from "../src/runners.ts";
import { type FakePeer, onlineNova } from "./fixtures/relay.ts";

describe("one save of a runner's Details (FOX-303)", () => {
	let store: RunnerStore;
	let relay: Relay;
	let runner: FakePeer;
	let runs: number;

	beforeEach(async () => {
		store = new RunnerStore(":memory:");
		const key = await generateSigningKey();
		store.add(key.pub, "NOVA", "nova");
		relay = new Relay({
			store,
			repos: () => [{ name: "fox", path: "work/fox" }],
		});
		runner = await onlineNova(relay, key);
		await relay.runnerMessage(
			runner,
			JSON.stringify({
				t: "status",
				autoStart: true,
				agents: ["one", "none"].map((id) => ({
					id,
					kind: "claude",
					claude: {
						loggedIn: true,
						...(id === "one" && { account: "acct-a" }),
					},
				})),
			}),
		);
		runner.take();
		runs = 0;
		relay.onSchedulingChange = () => runs++;
	});

	/** All the store holds of what Details sets. */
	const stored = () => ({
		limit: store.limits().nova,
		testLimit: store.testLimits().nova,
		repoOff: store.repoOff().nova ?? [],
		thresholds: store.thresholdsOf("acct-a"),
		total: store.totalOf("acct-a")?.usd,
	});
	const thresholds = { five_hour: 70, seven_day: 75 };
	const all: RunnerSettings = {
		limit: 3,
		testLimit: 2,
		repos: { fox: false },
		agents: { one: { thresholds, total: 40 } },
	};

	test("everything given is saved, and the scheduler runs once", () => {
		relay.setSettings("nova", all);
		assert.deepEqual(stored(), {
			limit: 3,
			testLimit: 2,
			repoOff: ["fox"],
			thresholds,
			total: 40,
		});
		assert.equal(runs, 1);
	});

	test("what is left out keeps its value, and the runner hears no thresholds", () => {
		relay.setSettings("nova", all);
		runner.take();
		relay.setSettings("nova", { limit: 1 });
		assert.deepEqual(stored(), {
			limit: 1,
			testLimit: 2,
			repoOff: ["fox"],
			thresholds,
			total: 40,
		});
		assert.deepEqual(runner.take(), []);
	});

	test("one refused value: nothing is saved, nobody is told", () => {
		const before = stored();
		assert.deepEqual(before.thresholds, DEFAULT_STOP_THRESHOLDS);
		const refused: [RunnerSettings, RegExp][] = [
			[{ ...all, limit: 6 }, /whole number 1–5/],
			[{ ...all, testLimit: 0 }, /whole number 1–5/],
			[{ ...all, repos: { fox: false, gone: false } }, /gone is not on/],
			[
				{
					...all,
					agents: { one: { thresholds: { five_hour: 70, seven_day: 101 } } },
				},
				/from 1 to 100/,
			],
			[{ ...all, agents: { one: { thresholds, total: 0 } } }, /more than \$0/],
			[
				{ ...all, agents: { one: { thresholds }, none: { total: 5 } } },
				/none is not logged in/,
			],
			[{ ...all, agents: { gone: { total: 5 } } }, /no agent gone/],
		];
		for (const [settings, why] of refused) {
			assert.throws(
				() => relay.setSettings("nova", settings),
				(e) => e instanceof RunnerError && why.test(e.message),
			);
			assert.deepEqual(stored(), before, String(why));
		}
		assert.throws(() => relay.setSettings("lab", all), /no such runner/);
		assert.deepEqual(runner.take(), []);
		assert.equal(runs, 0);
	});
});
