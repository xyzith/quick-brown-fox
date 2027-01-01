import assert from "node:assert/strict";
import { test } from "node:test";
import {
	generateSigningKey,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import { TicketStore } from "../src/tickets.ts";

const S = "0b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
const stop = { sessionId: S, reason: "boom", at: "2026-12-22T00:00:00Z" };

async function running() {
	const s = new TicketStore(":memory:", undefined, TEST_REPOS);
	const { id } = s.create(
		{
			title: "Tunnel",
			repo: "fox",
			story: "As the owner I want a tunnel.",
			acceptance: ["Given x, When y, Then z"],
			weight: "light",
		},
		"user",
	);
	const key = await generateSigningKey();
	s.setStatusByUser(
		id,
		"ready",
		undefined,
		await signAuthorization(key, s.get(id) as Ticket),
	);
	s.start(id, S, "nova");
	return { s, id };
}

test("a runner's stops mark its running tickets, and the ones it leaves out lose the mark (FOX-357)", async () => {
	const { s, id } = await running();
	const stops = [{ ticket: id, ...stop }];
	assert.deepEqual(s.setStops("nova", stops), [id]);
	assert.deepEqual(s.get(id)?.sessionStop, stop);
	assert.equal(s.get(id)?.status, "running");
	assert.deepEqual(s.setStops("nova", stops), [], "nothing new");
	assert.deepEqual(s.setStops("rho", []), [], "not its ticket");
	assert.deepEqual(s.setStops("nova", []), [id]);
	assert.equal(s.get(id)?.sessionStop, undefined);
	assert.deepEqual(s.setStops("rho", stops), []);
	assert.deepEqual(
		s.setStops("nova", [{ ...stops[0], sessionId: "other" }]),
		[],
		"not a session of the ticket",
	);
});

test("a cancelled ticket has no mark (FOX-357)", async () => {
	const { s, id } = await running();
	s.setStops("nova", [{ ticket: id, ...stop }]);
	s.setStatusByUser(id, "cancelled");
	assert.equal(s.get(id)?.sessionStop, undefined);
	assert.deepEqual(s.setStops("nova", [{ ticket: id, ...stop }]), []);
});
