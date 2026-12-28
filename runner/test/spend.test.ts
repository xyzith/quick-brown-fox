import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SpendMeter, SpendRates, SpentTotal } from "../src/spend.ts";

const said = (id: string, input: number, text = "") => ({
	type: "assistant",
	message: {
		id,
		model: "claude-x",
		usage: { input_tokens: input },
		content: [{ type: "text", text }],
	},
});
const result = (total_cost_usd: number) => ({ type: "result", total_cost_usd });
const near = (a: number, b: number) =>
	assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);

describe("SpendMeter (FOX-196)", () => {
	test("a turn in flight is estimated, its result puts the real cost there", () => {
		const m = new SpendMeter(new SpendRates());
		const guess = m.push(said("1", 100_000));
		assert.ok(guess > 0);
		near(m.open, guess);
		near(guess + m.push(result(3)), 3);
		assert.equal(m.open, 0);
	});

	test("a response's usage counts once, however many events carry it", () => {
		const m = new SpendMeter(new SpendRates());
		m.push(said("1", 100_000));
		assert.equal(m.push(said("1", 100_000)), 0);
		assert.ok(m.push(said("1", 100_000, "more text")) > 0);
		assert.ok(m.push(said("2", 100_000)) > 0);
	});

	test("a too high estimate is taken back from the agent's total by later spending, also another session's", () => {
		const rates = new SpendRates();
		const total = new SpentTotal();
		const m = new SpendMeter(rates);
		const guess = m.push(said("1", 1_000_000));
		total.add(guess);
		total.add(m.push(result(guess / 2)));
		near(total.value, guess);
		total.add(new SpendMeter(rates).push(result(guess)));
		near(total.value, guess * 1.5);
	});

	test("a resumed session's earlier cost is not counted again", () => {
		near(new SpendMeter(new SpendRates(), 10).push(result(12)), 2);
	});

	test("a finished turn corrects the rate of the next", () => {
		const rates = new SpendRates();
		const m = new SpendMeter(rates);
		const first = m.push(said("1", 1_000_000));
		m.push(result(first * 4));
		near(new SpendMeter(rates).push(said("2", 1_000_000)), first * 2);
	});

	test("other events and claude's own lines cost nothing", () => {
		const m = new SpendMeter(new SpendRates());
		assert.equal(m.push({ type: "user" }), 0);
		assert.equal(m.push(null), 0);
		const own = said("1", 1000);
		own.message.model = "<synthetic>";
		assert.equal(m.push(own), 0);
	});
});
