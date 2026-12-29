import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import {
	generateSigningKey,
	type RunnerSettings,
	type RunnerView,
	type SigningKey,
} from "@fox/shared";
import {
	type AccountUse,
	addSpent,
	addWindow,
	measuredTotal,
	NO_USE,
} from "../src/account-use.ts";
import { Relay } from "../src/relay.ts";
import { RunnerError, RunnerStore } from "../src/runners.ts";
import { FakePeer, onlineNova } from "./fixtures/relay.ts";

const near = (actual: number | undefined, expected: number) =>
	assert.ok(
		actual !== undefined && Math.abs(actual - expected) < expected * 0.01,
		`${actual} is not about ${expected}`,
	);

describe("measuring an account's 5-hour total (FOX-196)", () => {
	let u: AccountUse;
	let spent: number;
	beforeEach(() => {
		u = addWindow(addSpent(NO_USE, "nova/a", 100), at(0));
		spent = 100;
	});
	const at = (utilization: number, resetsAt = 1) => ({ utilization, resetsAt });
	const spend = (usd: number, to: number, resetsAt = 1) => {
		spent += usd;
		u = addWindow(addSpent(u, "nova/a", spent), at(to, resetsAt));
	};

	test("cost over the rise it made; too little rise measures nothing", () => {
		assert.equal(measuredTotal(NO_USE), undefined);
		spend(1, 0.02);
		assert.equal(measuredTotal(u), undefined);
		spend(1.5, 0.05);
		near(measuredTotal(u), 50);
	});

	test("cost that has not moved the use yet counts with the next rise", () => {
		spend(1, 0);
		spend(1, 0);
		assert.equal(measuredTotal(u), undefined);
		spend(2, 0.1);
		near(measuredTotal(u), 40);
	});

	test("recent use weighs most: a doubled plan shows within one window", () => {
		for (let i = 1; i <= 10; i++) spend(4, i / 10);
		near(measuredTotal(u), 40);
		spend(0, 0, 2);
		for (let i = 1; i <= 10; i++) spend(8, i / 10, 2);
		const total = measuredTotal(u) ?? 0;
		assert.ok(total > 70 && total <= 80, `${total}`);
	});

	test("a doubled or halved limit shows within 20% of use, one dear percent hardly (FOX-209)", () => {
		for (let i = 1; i <= 5; i++) spend(8, i / 10);
		near(measuredTotal(u), 80);
		spend(4, 0.6);
		spend(4, 0.7);
		assert.ok((measuredTotal(u) ?? 0) <= 55, `${measuredTotal(u)}`);
		spend(0, 0, 2);
		for (let i = 1; i <= 7; i++) spend(4, i / 10, 2);
		near(measuredTotal(u), 40);
		spend(8, 0.8, 2);
		spend(8, 0.9, 2);
		assert.ok((measuredTotal(u) ?? 0) >= 65, `${measuredTotal(u)}`);
		spend(0, 0, 3);
		for (let i = 1; i <= 60; i++) spend(0.8, i / 100, 3);
		const was = measuredTotal(u) ?? 0;
		near(was, 80);
		spend(1.6, 0.61, 3);
		assert.ok((measuredTotal(u) ?? 0) < was * 1.1, `${measuredTotal(u)}`);
	});

	test("every runner's cost counts", () => {
		u = addSpent(u, "rho/a", 7);
		u = addSpent(u, "rho/a", 9);
		spend(2, 0.1);
		near(measuredTotal(u), 40);
	});

	test("a runner started again counts from 0", () => {
		u = addSpent(u, "nova/a", 0);
		u = addSpent(u, "nova/a", 4);
		u = addWindow(u, at(0.1));
		near(measuredTotal(u), 40);
	});

	test("a rise with no known cost says nothing", () => {
		spend(4, 0.1);
		u = addWindow(u, at(0.5));
		near(measuredTotal(u), 40);
		spend(4, 0.6);
		near(measuredTotal(u), 40);
	});

	test("an old, lower use (an idle runner's after a hub restart) is not a rise from there", () => {
		spend(20, 0.5);
		u = addWindow(u, at(0.4));
		spend(1, 0.5);
		near(measuredTotal(u), 40);
		spend(3, 0.6);
		near(measuredTotal(u), 40);
	});
});

describe("5-hour totals at the relay (FOX-196)", () => {
	let store: RunnerStore;
	let relay: Relay;
	let key: SigningKey;
	let runner: FakePeer;
	const RESET = Date.now() + 3_600_000;

	const status = (
		agents: Record<string, { account?: string; use: number; spent: number }>,
	) =>
		relay.runnerMessage(
			runner,
			JSON.stringify({
				t: "status",
				autoStart: true,
				agents: Object.entries(agents).map(([id, a]) => ({
					id,
					kind: "claude",
					claude: { loggedIn: true, ...(a.account && { account: a.account }) },
					quota: {
						ok: true,
						windows: { five_hour: { utilization: a.use, resetsAt: RESET } },
					},
					spent: a.spent,
				})),
			}),
		);

	const setTotal = (agent: string, total: unknown) =>
		relay.setSettings("nova", {
			agents: { [agent]: { total } },
		} as RunnerSettings);

	beforeEach(async () => {
		store = new RunnerStore(":memory:");
		key = await generateSigningKey();
		store.add(key.pub, "NOVA", "nova");
		relay = new Relay({ store });
		runner = await onlineNova(relay, key);
	});

	test("measured from status frames, shown and used, for that account only", async () => {
		const b = new FakePeer();
		relay.browserConnected(b);
		const other = { account: "acct-b", use: 0.1, spent: 0 };
		const one = { account: "acct-a", use: 0, spent: 0 };
		await status({ one, other });
		await status({ one: { ...one, use: 0.1, spent: 4 }, other });
		const views = b.take().findLast((f) => f.t === "runner")
			?.runners as RunnerView[];
		const [a, o] = views[0]?.agents ?? [];
		near(a?.total?.usd, 40);
		assert.equal(a?.total?.manual, false);
		assert.equal(o?.total, undefined);
		assert.equal("spent" in (a ?? {}), false);
		near(relay.schedulingState("nova", "one").quota?.fiveHourTotal, 40);
	});

	test("two agents of a runner on one account made the rise together", async () => {
		const at = (use: number, spent: number) => ({
			account: "acct-a",
			use,
			spent,
		});
		await status({ one: at(0, 0), two: at(0, 0) });
		await status({ one: at(0.1, 4), two: at(0.1, 4) });
		near(relay.schedulingState("nova", "two").quota?.fiveHourTotal, 80);
	});

	test("a typed total goes before the measured one until it is cleared", async () => {
		const one = { account: "acct-a", use: 0, spent: 0 };
		await status({ one });
		await status({ one: { ...one, use: 0.1, spent: 4 } });
		const total = () =>
			relay.schedulingState("nova", "one").quota?.fiveHourTotal;
		setTotal("one", 123);
		assert.equal(total(), 123);
		setTotal("one", null);
		near(total(), 40);
	});

	test("refused for a bad amount, an unknown agent and one with no account", async () => {
		await status({
			one: { account: "acct-a", use: 0, spent: 0 },
			none: { use: 0, spent: 0 },
		});
		for (const bad of [0, -1, "5"])
			assert.throws(() => setTotal("one", bad), RunnerError);
		assert.throws(() => setTotal("gone", 5), /no agent gone/);
		assert.throws(() => setTotal("none", 5), /not logged in/);
	});
});
