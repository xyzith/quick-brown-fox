import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { grokUsage, parseBilling } from "../src/grok/usage.ts";

const END = "2026-12-31T00:00:00Z";
const billing = (config: object) => ({
	config: {
		currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: END },
		...config,
	},
	subscription_tier: "SuperGrok",
});

describe("a Grok account's usage (FOX-230)", () => {
	test("the weekly period is the 7-day window; a missing percent is nothing used", () => {
		const week = (utilization: number) => ({
			windows: {
				seven_day: {
					utilization,
					resetsAt: Date.parse(END),
					status: "allowed",
				},
			},
			plan: "SuperGrok",
		});
		assert.deepEqual(
			parseBilling(billing({ creditUsagePercent: 92 })),
			week(0.92),
		);
		assert.deepEqual(parseBilling(billing({})), week(0));
	});

	test("anything else is an error, never a use", () => {
		for (const r of [
			undefined,
			{},
			billing({ creditUsagePercent: "5" }),
			billing({ currentPeriod: { type: "OTHER", end: END } }),
			billing({ currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY" } }),
		])
			assert.throws(() => parseBilling(r), /no weekly use/);
	});

	test("initialize, then the billing call; what the CLI asks meanwhile is ignored", () => {
		const { first, read } = grokUsage("grok", undefined);
		assert.equal(JSON.parse(first).method, "initialize");
		const sent: string[] = [];
		const write = (t: string) => void sent.push(t);
		read({ jsonrpc: "2.0", id: 1, method: "fs/read_text_file" }, write);
		assert.deepEqual(sent, []);
		read({ jsonrpc: "2.0", id: 1, result: {} }, write);
		assert.equal(JSON.parse(sent[0]).method, "_x.ai/billing");
		const id = JSON.parse(sent[0]).id;
		assert.equal(
			read({ id, result: billing({ creditUsagePercent: 5 }) }, write)?.windows
				.seven_day.utilization,
			0.05,
		);
		assert.throws(
			() => read({ id, error: { code: -32601, message: "x" } }, write),
			/_x\.ai\/billing.*-32601/,
		);
	});
});
