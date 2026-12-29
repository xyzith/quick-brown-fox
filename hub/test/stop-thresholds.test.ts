import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import {
	DEFAULT_STOP_THRESHOLDS,
	generateSigningKey,
	type RunnerView,
	type SigningKey,
	type StopThresholds,
} from "@fox/shared";
import { Relay } from "../src/relay.ts";
import { RunnerError, RunnerStore } from "../src/runners.ts";
import { FakePeer, onlineNova } from "./fixtures/relay.ts";

const RESET = Date.now() + 3_600_000;

describe("stop thresholds in the store (FOX-197)", () => {
	test("an account keeps what was set; one never set, or none, has 80 and 90", () => {
		const s = new RunnerStore(":memory:");
		assert.deepEqual(s.thresholds(), []);
		s.setThresholds("acct-a", { five_hour: 95, seven_day: 97 });
		s.setThresholds("acct-a", { five_hour: 1, seven_day: 100 });
		assert.deepEqual(s.thresholds(), [
			{ account: "acct-a", five_hour: 1, seven_day: 100 },
		]);
		assert.deepEqual(s.thresholdsOf("acct-b"), {
			five_hour: 80,
			seven_day: 90,
		});
		assert.deepEqual(s.thresholdsOf(undefined), DEFAULT_STOP_THRESHOLDS);
	});

	test("anything but two whole numbers from 1 to 100 is refused and changes nothing", () => {
		const s = new RunnerStore(":memory:");
		s.setThresholds("acct-a", { five_hour: 70, seven_day: 75 });
		for (const bad of [0, 101, 80.5, "80", null, undefined]) {
			assert.throws(
				() => s.setThresholds("acct-a", { five_hour: bad, seven_day: 90 }),
				RunnerError,
			);
			assert.throws(
				() => s.setThresholds("acct-a", { five_hour: 80, seven_day: bad }),
				RunnerError,
			);
		}
		assert.throws(() => s.setThresholds("acct-a", null), RunnerError);
		assert.deepEqual(s.thresholdsOf("acct-a"), {
			five_hour: 70,
			seven_day: 75,
		});
	});
});

describe("stop thresholds at the relay (FOX-197)", () => {
	let store: RunnerStore;
	let relay: Relay;
	let key: SigningKey;
	let runner: FakePeer;

	/** The runner reports agents of these accounts, each at 85% of its 5 hours. */
	const status = (accounts: Record<string, string | undefined>) =>
		relay.runnerMessage(
			runner,
			JSON.stringify({
				t: "status",
				autoStart: true,
				agents: Object.entries(accounts).map(([id, account]) => ({
					id,
					kind: "claude",
					claude: { loggedIn: true, ...(account && { account }) },
					quota: {
						ok: false,
						resetsAt: RESET,
						reason: "five_hour",
						windows: { five_hour: { utilization: 0.85, resetsAt: RESET } },
					},
				})),
			}),
		);

	beforeEach(async () => {
		store = new RunnerStore(":memory:");
		key = await generateSigningKey();
		store.add(key.pub, "NOVA", "nova");
		relay = new Relay({ store });
		runner = await onlineNova(relay, key);
	});

	test("a save reaches the runner, every agent of the account and the scheduler", async () => {
		await status({ one: "acct-a", two: "acct-a", other: "acct-b" });
		const b = new FakePeer();
		relay.browserConnected(b);
		b.take();
		runner.take();
		let runs = 0;
		relay.onSchedulingChange = () => {
			// The runner has the frame before the scheduler can send it a start.
			assert.equal(runner.sent.at(-1)?.t, "thresholds");
			runs++;
		};
		assert.equal(relay.schedulingState("nova", "one").quota?.ok, false);
		const t = { five_hour: 95, seven_day: 97 };
		relay.setSettings("nova", { agents: { one: { thresholds: t } } });
		assert.equal(runs, 1);
		assert.deepEqual(runner.take(), [
			{ t: "thresholds", accounts: [{ account: "acct-a", ...t }] },
		]);
		const views = b.take().findLast((f) => f.t === "runner")
			?.runners as RunnerView[];
		assert.deepEqual(
			views[0]?.agents.map((a) => a.thresholds),
			[t, t, DEFAULT_STOP_THRESHOLDS],
		);
		assert.equal(relay.schedulingState("nova", "two").quota?.ok, true);
		assert.equal(relay.schedulingState("nova", "other").quota?.ok, false);
	});

	test("refused for a bad value, an unknown agent and an agent with no account", async () => {
		await status({ one: "acct-a", none: undefined });
		const t = { five_hour: 95, seven_day: 97 };
		runner.take();
		const set = (agent: string, thresholds: StopThresholds) => () =>
			relay.setSettings("nova", { agents: { [agent]: { thresholds } } });
		assert.throws(set("one", { ...t, five_hour: 101 }), /from 1 to 100/);
		assert.throws(set("gone", t), /no agent gone/);
		assert.throws(set("none", t), /not logged in to an account/);
		assert.deepEqual(store.thresholds(), []);
		assert.deepEqual(runner.take(), []);
	});

	test("a runner that connects gets the thresholds before it is told it is paired", async () => {
		store.setThresholds("acct-a", { five_hour: 95, seven_day: 97 });
		const again = await onlineNova(relay, key);
		assert.deepEqual(
			again.raw.slice(1, 3).map((f) => f.t),
			["thresholds", "auth.state"],
		);
	});
});
