import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ALL_CAPS, type Ticket } from "@fox/shared";
import {
	type RunnerBoard,
	startAgent,
	startBlockOf,
	waitReasons,
} from "../web/src/ticket-util.ts";
import { agent, board, runner } from "./fixtures/board.ts";
import { T } from "./fixtures/relay.ts";

const NOW = Date.parse("2026-01-01T12:00:00Z");
const ready = T(1, "ready", "2026-01-01T00:00:00Z");
const shut = { ok: false, resetsAt: NOW + 3_600_000, reason: "five_hour" };
const texts = (r: RunnerBoard, t: Ticket = ready, list: Ticket[] = [t]) =>
	waitReasons(t, r, list, [], NOW).map((w) => w.text);

describe("waitReasons (FOX-178)", () => {
	test("nothing while some agent can take it, whatever stops the others", () => {
		const off = runner("nova", [agent("a")], { autoStart: false });
		assert.deepEqual(texts(board(off, runner("rho", [agent("b")]))), []);
	});

	test("a paused runner is named once, whatever agents it has", () => {
		const off = runner("nova", [agent("a"), agent("b")], { autoStart: false });
		const rho = runner("rho", [agent("c")], { autoStart: false });
		assert.deepEqual(texts(board(off, rho)), [
			"NOVA auto-start is off",
			"RHO auto-start is off",
		]);
	});

	test("a full machine once, however many agents it has", () => {
		const r = board(runner("nova", [agent("a"), agent("b")]));
		const running = { ...T(2, "running"), ranOn: "nova", agent: "a" };
		assert.deepEqual(texts(r, ready, [ready, running]), [
			"NOVA is at its limit (1/1)",
		]);
	});

	test("an account out of quota once, by its email, on whichever runners", () => {
		const claude = { account: "x", email: "x@example.com" };
		const a = agent("a", { claude, quota: shut });
		const r = board(
			runner("nova", [a], { quota: shut, claude }),
			runner("rho", [{ ...a, id: "b" }], { quota: shut, claude }),
		);
		const got = texts(r);
		assert.equal(got.length, 1);
		assert.match(got[0], /^Quota paused, resets at .+ \(x@example\.com\)$/);
	});

	test("a ticket that ran waits for its own agent only", () => {
		const r = board(runner("nova", [agent("a", { quota: shut }), agent("b")]));
		const got = texts(r, { ...ready, ranOn: "nova", agent: "a" });
		assert.equal(got.length, 1);
		assert.match(got[0], /^Quota paused/);
	});

	test("an art ticket says when no agent it can go to has Art on (FOX-176)", () => {
		const art: Ticket = { ...ready, kind: "art" };
		const on = { caps: { tickets: false, chat: true, art: true, draw: false } };
		const nova = runner("nova", [agent("a", on)]);
		const rho = runner("rho", [agent("b")]);
		const none = /^No agent it can go to has Art on/;
		assert.match(texts(board(rho), art).join(), none);
		assert.deepEqual(texts(board(nova, rho), art), []);
		assert.deepEqual(texts(board(rho)), []);
		// Offline since the hub started: its agents, and their switches, are not known.
		const gone = board(runner("nova", [], { online: false }));
		assert.deepEqual(
			texts({ ...gone, agentOrder: [{ runner: "nova", agent: "a" }] }, art),
			[],
		);
		// Reassigned to a runner whose agents have it off.
		const handover = { from: "nova", to: "rho", at: "x", sessions: [] };
		assert.match(
			texts(board(nova, rho), { ...art, ranOn: "rho", handover }).join(),
			none,
		);
	});

	test("one reassigned to a runner: an agent with Tickets off is not named", () => {
		const off = {
			caps: { tickets: false, chat: true, art: false, draw: false },
			quota: shut,
		};
		const r = board(
			runner("nova", [agent("a", off), agent("b", { quota: shut })]),
		);
		const handover = { from: "rho", to: "nova", at: "x", sessions: [] };
		const got = texts(r, { ...ready, ranOn: "nova", handover });
		assert.equal(got.length, 1);
		assert.match(got[0], /^Quota paused.*\(b@example\.com\)$/);
	});
});

describe("startAgent: the agent a manual Start runs with (FOX-178)", () => {
	const pick = (r: RunnerBoard, list: Ticket[] = [ready], on?: string) =>
		startAgent(ready, r, list, [], NOW, on);
	const block = (r: RunnerBoard, list: Ticket[] = [ready]) =>
		startBlockOf(ready, r, list, [], NOW);

	test("the first in the agent order; the named runner's only", () => {
		const r = board(runner("nova", [agent("a")]), runner("rho", [agent("b")]));
		r.agentOrder = r.agentOrder.toReversed();
		assert.deepEqual(pick(r), { runner: "rho", agent: "b" });
		assert.deepEqual(pick(r, [ready], "nova"), { runner: "nova", agent: "a" });
	});

	test("a paused runner with room is taken over a full one, and Start stays on", () => {
		const r = board(
			runner("nova", [agent("a")]),
			runner("rho", [agent("b")], { autoStart: false }),
		);
		const list = [ready, { ...T(2, "running"), ranOn: "nova", agent: "a" }];
		assert.deepEqual(pick(r, list), { runner: "rho", agent: "b" });
		assert.equal(block(r, list), undefined);
	});

	test("the first agent's account used up: the runner's next agent, and Start stays on", () => {
		const r = board(
			runner("nova", [agent("a", { quota: shut }), agent("b")], {
				quota: shut,
			}),
		);
		assert.deepEqual(pick(r), { runner: "nova", agent: "b" });
		assert.equal(block(r), undefined);
	});

	test("a runner that takes no new tickets, only when the owner names it", () => {
		const r = board(
			runner(
				"nova",
				[
					agent("a", {
						caps: { tickets: false, chat: true, art: false, draw: false },
					}),
				],
				{
					caps: { ...ALL_CAPS, tickets: false },
				},
			),
		);
		assert.equal(pick(r), undefined);
		assert.deepEqual(pick(r, [ready], "nova"), { runner: "nova", agent: "a" });
	});
});
