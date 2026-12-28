import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseRunnerFrame } from "../src/frames.ts";
import {
	hitRate,
	parsePlannerReport,
	parseRunnerUsage,
	pctText,
	sumContextStats,
	ticketTokens,
	writeRatio,
} from "../src/usage.ts";

const tk = (
	input: number,
	cacheWrite: number,
	cacheRead: number,
	output: number,
) => ({
	input,
	cacheWrite,
	cacheRead,
	output,
});

describe("usage (FOX-98)", () => {
	test("hit rate and write ratio are shares of all input; none without input", () => {
		const t = tk(10, 90, 900, 5);
		assert.equal(hitRate(t), 0.9);
		assert.equal(writeRatio(t), 0.09);
		assert.equal(pctText(hitRate(t)), "90.0%");
		assert.equal(pctText(writeRatio(tk(1, 2, 0, 0))), "66.7%");
		assert.equal(hitRate(tk(0, 0, 0, 7)), undefined);
		assert.equal(writeRatio(undefined), undefined);
		assert.equal(pctText(undefined), "—");
	});

	test("ticketTokens sums the runners' shares; none without any", () => {
		assert.equal(ticketTokens({}), undefined);
		assert.deepEqual(
			ticketTokens({
				usage: {
					nova: { tokens: tk(1, 2, 3, 4), sessions: [] },
					rho: { tokens: tk(10, 20, 30, 40), sessions: [] },
				},
			}),
			tk(11, 22, 33, 44),
		);
	});

	test("parseRunnerUsage takes well-formed tokens and session shares only", () => {
		const s = {
			session: "s1",
			role: "worker",
			usd: 0.5,
			tokens: tk(1, 1, 1, 1),
		};
		assert.deepEqual(
			parseRunnerUsage({ tokens: tk(1, 1, 1, 1), sessions: [s] }),
			{
				tokens: tk(1, 1, 1, 1),
				sessions: [s],
			},
		);
		assert.deepEqual(parseRunnerUsage({ tokens: tk(0, 0, 0, 0) }), {
			tokens: tk(0, 0, 0, 0),
			sessions: [],
		});
		assert.equal(parseRunnerUsage({}), undefined);
		for (const bad of [
			{ ...tk(1, 1, 1, 1), input: -1 },
			{ ...tk(1, 1, 1, 1), output: 1.5 },
			{ input: 1 },
		])
			assert.equal(parseRunnerUsage({ tokens: bad }), undefined);
		for (const bad of [
			{ ...s, role: "planner" },
			{ ...s, usd: -1 },
			{ ...s, session: "" },
			{ ...s, tokens: {} },
		])
			assert.equal(
				parseRunnerUsage({ tokens: tk(1, 1, 1, 1), sessions: [bad] }),
				undefined,
			);
	});

	test("parsePlannerReport needs usd, tokens and a time", () => {
		const at = "2026-12-01T10:00:00.000Z";
		assert.deepEqual(
			parsePlannerReport({ usd: 1, tokens: tk(1, 2, 3, 4), at }),
			{
				usd: 1,
				tokens: tk(1, 2, 3, 4),
				at,
			},
		);
		assert.equal(
			parsePlannerReport({ usd: 1, tokens: tk(1, 2, 3, 4), at: "x" }),
			undefined,
		);
		assert.equal(
			parsePlannerReport({ usd: "1", tokens: tk(1, 2, 3, 4), at }),
			undefined,
		);
		assert.equal(parsePlannerReport({ usd: 1, at }), undefined);
	});

	test("planner.usage is a ticketless runner op", () => {
		const f = {
			t: "ticket",
			rid: "r",
			session: "s",
			op: "planner.usage",
			args: {},
		};
		assert.equal(parseRunnerFrame(JSON.stringify(f))?.t, "ticket");
		assert.equal(
			parseRunnerFrame(JSON.stringify({ ...f, ticket: 1 })),
			undefined,
		);
	});
});

describe("context stats (FOX-114)", () => {
	const share = {
		session: "s1",
		role: "ticket",
		usd: 0.5,
		tokens: tk(1, 2, 3, 4),
	};
	test("parseRunnerUsage keeps turns and peakContext when sent, none when not, refuses malformed ones", () => {
		const of = (extra: object) =>
			parseRunnerUsage({
				tokens: tk(1, 2, 3, 4),
				sessions: [{ ...share, ...extra }],
			})?.sessions[0];
		assert.deepEqual(of({ turns: 3, peakContext: 9 }), {
			...share,
			turns: 3,
			peakContext: 9,
		});
		assert.deepEqual(of({}), share);
		assert.equal(of({ turns: -1 }), undefined);
		assert.equal(of({ peakContext: 1.5 }), undefined);
		assert.equal(of({ turns: "3" }), undefined);
	});

	test("parsePlannerReport likewise", () => {
		const base = {
			usd: 1,
			tokens: tk(1, 1, 1, 1),
			at: "2026-12-01T00:00:00.000Z",
		};
		assert.deepEqual(
			parsePlannerReport({ ...base, turns: 2, peakContext: 5 }),
			{
				...base,
				turns: 2,
				peakContext: 5,
			},
		);
		assert.deepEqual(parsePlannerReport(base), base);
		assert.equal(parsePlannerReport({ ...base, turns: null }), undefined);
	});

	test("sumContextStats sums turns and keeps the largest peak, each only from parts that have it", () => {
		assert.deepEqual(sumContextStats([]), {});
		assert.deepEqual(sumContextStats([{}, {}]), {});
		assert.deepEqual(
			sumContextStats([
				{ turns: 2, peakContext: 50 },
				{},
				{ turns: 3, peakContext: 20 },
			]),
			{ turns: 5, peakContext: 50 },
		);
		assert.deepEqual(sumContextStats([{ turns: 0 }]), { turns: 0 });
	});
});
