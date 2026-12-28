import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	generateSigningKey,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import { TicketStore } from "../src/tickets.ts";

const key = await generateSigningKey();
const spec = {
	title: "Tunnel",
	repo: "fox",
	story: "As the owner I want a tunnel.",
	acceptance: ["Given x, When y, Then z"],
	weight: "light",
};
const S = "0b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
const J = "00000000-0000-4000-8000-000000000001";
const running = async () => {
	let n = 0;
	const s = new TicketStore(
		":memory:",
		() => `2026-12-20T00:00:${String(n++).padStart(2, "0")}Z`,
		TEST_REPOS,
	);
	const t = s.create(spec, "user");
	s.setStatusByUser(
		t.id,
		"ready",
		undefined,
		await signAuthorization(key, s.get(t.id) as Ticket),
	);
	s.start(t.id, S);
	return { s, id: t.id };
};
const wait = { job: J, kind: "e2e" as const, runners: ["nova"] };

describe("TicketStore test waits (FOX-161)", () => {
	test("waitTest flags a running ticket only", async () => {
		const { s, id } = await running();
		const t = s.waitTest(id, wait);
		assert.equal(t.waitingTest?.job, J);
		assert.ok(t.waitingTest?.since);
		const other = s.create(spec, "user");
		assert.throws(() => s.waitTest(other.id, wait), /not running/);
	});

	test("testWaitOver marks it due once, clears it, and leaves another job's flag", async () => {
		const { s, id } = await running();
		s.waitTest(id, wait);
		assert.equal(s.testWaitOver(id, "other", true), false);
		assert.equal(s.testWaitOver(id, J, false), true);
		assert.equal(s.get(id)?.waitingTest?.due, true);
		assert.equal(s.testWaitOver(id, J, false), false, "already due");
		assert.equal(s.testWaitOver(id, J, true), true);
		assert.equal(s.get(id)?.waitingTest, undefined);
	});

	test("any status change drops the flag", async () => {
		const { s, id } = await running();
		s.waitTest(id, wait);
		s.setStatusByUser(id, "cancelled");
		assert.equal(s.get(id)?.waitingTest, undefined);
	});
});
