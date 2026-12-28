import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RunnerState, Ticket } from "@fox/shared";
import { StartGate } from "../src/start-gate.ts";

const T = (id: number, o: Partial<Ticket> = {}): Ticket => ({
	id,
	title: `t${id}`,
	repo: "fox",
	story: "s",
	acceptance: [],
	status: "ready",
	weight: "light",
	priority: "medium",
	decisions: [],
	followups: [],
	manualSteps: [],
	tests: {},
	sessions: [],
	createdAt: "2026-01-01T00:00:00Z",
	updatedAt: "2026-01-01T00:00:00Z",
	...o,
});

function gate(
	list: Ticket[],
	o: { nova?: RunnerState; now?: () => number } = {},
) {
	return new StartGate({
		tickets: () => list,
		runner: (id) => ({
			name: id === "nova" ? "NOVA" : "Rho",
			...(id === "nova" ? (o.nova ?? { online: true }) : { online: true }),
		}),
		limits: () => ({ nova: 2, rho: 1 }),
		holdMs: 1000,
		now: o.now ?? (() => 0),
	});
}

describe("StartGate (#54)", () => {
	test("a start let through holds its place: it counts as running on that runner until op start", () => {
		const list = [T(1), T(2), T(3)];
		const g = gate(list);
		g.check(1, "nova");
		assert.deepEqual(
			g.withHolds(list).map((t) => [t.id, t.status, t.ranOn]),
			[
				[1, "running", "nova"],
				[2, "ready", undefined],
				[3, "ready", undefined],
			],
		);
		g.check(2, "nova");
		assert.throws(
			() => g.check(3, "nova"),
			/Start refused: NOVA is at its limit \(2\/2\)/,
		);
		// op start takes the held place, unchecked.
		g.release(1, "nova");
		assert.equal(g.withHolds(list)[0].status, "ready");
	});

	test("released, the ticket leaving ready or the hold expired: the place is free; a disconnect keeps it", () => {
		let now = 0;
		const list = [T(1), T(2), T(3)];
		const g = gate(list, { now: () => now });
		g.check(1, "nova");
		g.check(2, "nova");
		assert.equal(g.release(1, "nova"), true);
		g.check(3, "nova");
		// Ticket 3 refused (blocked): its hold goes with it.
		list[2] = { ...list[2], status: "blocked" };
		assert.equal(g.withHolds(list)[1].status, "running");
		assert.equal(g.withHolds(list)[2].status, "blocked");
		g.check(1, "nova");
		now = 1000;
		assert.ok(g.withHolds(list).every((t) => t.status !== "running"));
	});

	test("one start per ticket: another runner cannot be let through while one holds it; a missing or non-ready ticket is refused", () => {
		const list = [T(1), T(2, { status: "running", ranOn: "nova" })];
		const g = gate(list);
		g.check(1, "rho");
		assert.throws(() => g.check(1, "nova"), /Rho is starting this ticket/);
		g.check(1, "rho"); // the same runner trying again
		assert.equal(g.release(1, "nova"), false, "not NOVA's to release");
		assert.throws(() => g.check(9, "nova"), /does not exist/);
		assert.throws(() => g.check(2, "nova"), /is running/);
	});

	test("op start is never refused (its session runs); a conflict return is let through when full", () => {
		const list = [
			T(1, { status: "running", ranOn: "nova" }),
			T(2, { status: "running", ranOn: "nova" }),
			T(3),
			T(4, {
				authorization: {
					type: "ticket.authorize-conflict",
				} as unknown as Ticket["authorization"],
			}),
		];
		const g = gate(list);
		assert.throws(() => g.check(3, "nova"), /is at its limit \(2\/2\)/);
		g.release(3, "nova");
		g.check(4, "nova");
		g.release(4, "nova");
	});

	test("the quota: a gate shut by use refuses; shut only for a resume does not", () => {
		const list = [T(1)];
		const shut = (reason: string): RunnerState => ({
			online: true,
			quota: { ok: false, resetsAt: 100, reason },
		});
		assert.match(
			gate(list, { nova: shut("five_hour") }).refusal(1, "nova") ?? "",
			/Quota paused/,
		);
		assert.equal(
			gate(list, { nova: shut("resume") }).refusal(1, "nova"),
			undefined,
		);
	});
});
