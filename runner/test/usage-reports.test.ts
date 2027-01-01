import assert from "node:assert/strict";
import { test } from "node:test";
import { UsageReports } from "../src/runner/usage-reports.ts";
import type { Runner } from "../src/runner.ts";

type Ids = readonly string[] | undefined;

function reports(o: {
	onRead?: (ticket: number, r: UsageReports) => void | Promise<void>;
	deleted?: readonly string[];
}) {
	const reads: [number, Ids][] = [];
	const sent: number[] = [];
	const most = { atOnce: 0 };
	let now = 0;
	const hub = { state: "paired" as "paired" | undefined };
	const runner = {
		log: () => {},
		get hubState() {
			return hub.state;
		},
		quotaWatch: { meters: new Map() },
		sessions: {
			ticketUsage: async (ticket: number, known: Ids) => {
				reads.push([ticket, known]);
				most.atOnce = Math.max(most.atOnce, ++now);
				await new Promise((r) => setTimeout(r, 2));
				await o.onRead?.(ticket, r);
				now--;
				const sessions = (known ?? [`t${ticket}`, "new"])
					.filter((s) => !o.deleted?.includes(s))
					.map((session) => ({ session }));
				return { usd: sessions.length, tokens: {}, sessions };
			},
		},
		ticketCall: async (ticket: number) => {
			sent.push(ticket);
		},
	};
	const r = new UsageReports(runner as unknown as Runner);
	return { r, reads, sent, most, hub };
}

const ids = new Map([1, 2, 3].map((t) => [t, [`t${t}`]]));

test("reportCosts reads and sends one ticket after the other, from the given sessions", async () => {
	const w = reports({});
	await w.r.reportCosts(ids);
	assert.deepEqual(w.reads, [...ids]);
	assert.deepEqual(w.sent, [1, 2, 3]);
	assert.equal(w.most.atOnce, 1);
});

test("a turn that ends during the round is reported from the sessions of that moment", async () => {
	let ended = false;
	const w = reports({
		onRead: (t, r) => {
			if (t !== 1 || ended) return;
			ended = true;
			r.reportCost(1, "new");
			r.reportCost(3, "new");
		},
	});
	await w.r.reportCosts(ids);
	assert.deepEqual(
		w.reads.filter(([t]) => t === 1),
		[
			[1, ["t1"]],
			[1, undefined],
		],
	);
	assert.deepEqual(
		w.reads.filter(([t]) => t === 3),
		[[3, undefined]],
	);
});

test("a ticket whose sessions were all deleted since keeps its cost on the hub", async () => {
	const w = reports({ deleted: ["t2"] });
	await w.r.reportCosts(ids);
	assert.deepEqual(w.sent, [1, 3]);
});

test("the round ends with its connection, and the next one reports every ticket", async () => {
	let cut = false;
	const w = reports({
		onRead: () => {
			if (!cut) w.hub.state = undefined;
			cut = true;
		},
	});
	await w.r.reportCosts(ids);
	assert.deepEqual(w.sent, [1]);
	w.hub.state = "paired";
	const older = w.r.reportCosts(new Map(ids));
	await w.r.reportCosts(new Map([...ids].reverse()));
	await older;
	assert.deepEqual([...new Set(w.sent)].sort(), [1, 2, 3]);
	assert.ok(w.reads.length <= 6, `${w.reads.length} reads`);
});
