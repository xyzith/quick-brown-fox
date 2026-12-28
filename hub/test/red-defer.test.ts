import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	generateSigningKey,
	signAuthorization,
	type Ticket,
	type TicketKind,
} from "@fox/shared";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import { TicketStore } from "../src/tickets.ts";

const key = await generateSigningKey();
const S = "0b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
const RED = "00000000-0000-4000-8000-000000000001";
const RUN = "00000000-0000-4000-8000-000000000002";
const C = "a".repeat(40);
const running = async (kind: TicketKind = "feature") => {
	const s = new TicketStore(
		":memory:",
		() => "2026-12-22T00:00:00Z",
		TEST_REPOS,
	);
	const t = s.create(
		{
			title: "Tunnel",
			repo: "fox",
			story: "As the owner I want a tunnel.",
			acceptance: ["Given x, When y, Then z"],
			weight: "light",
			kind,
		},
		"user",
	);
	s.setStatusByUser(
		t.id,
		"ready",
		undefined,
		await signAuthorization(key, s.get(t.id) as Ticket),
	);
	s.start(t.id, S);
	return { s, id: t.id };
};

describe("TicketStore deferred RED jobs (FOX-179)", () => {
	test("deferRed records the job and commit of a running feature ticket only", async () => {
		const { s, id } = await running();
		const t = s.deferRed(id, RED, C);
		assert.deepEqual(t.redTest, {
			job: RED,
			commit: C,
			since: "2026-12-22T00:00:00Z",
		});
		const bug = await running("bug");
		assert.throws(() => bug.s.deferRed(bug.id, RED, C), /bug ticket/);
		assert.equal(bug.s.get(bug.id)?.redTest, undefined);
	});

	test("redSeen forgets only that job", async () => {
		const { s, id } = await running();
		s.deferRed(id, RED, C);
		assert.equal(s.redSeen(id, RUN), false);
		assert.equal(s.get(id)?.redTest?.job, RED);
		assert.equal(s.redSeen(id, RED), true);
		assert.equal(s.get(id)?.redTest, undefined);
	});

	test("waking a wait that listed the RED job forgets the RED job too", async () => {
		const { s, id } = await running();
		s.deferRed(id, RED, C);
		s.waitTest(id, { job: RUN, kind: "e2e", runners: ["nova"], red: RED });
		assert.equal(s.get(id)?.waitingTest?.red, RED);
		assert.equal(s.testWaitOver(id, RUN, false), true);
		assert.equal(s.get(id)?.redTest?.job, RED, "kept while only due");
		assert.equal(s.testWaitOver(id, RUN, true), true);
		assert.equal(s.get(id)?.waitingTest, undefined);
		assert.equal(s.get(id)?.redTest, undefined);
	});

	test("any status change forgets the deferred RED job", async () => {
		const { s, id } = await running();
		s.deferRed(id, RED, C);
		s.setStatusByUser(id, "cancelled");
		assert.equal(s.get(id)?.redTest, undefined);
	});
});
