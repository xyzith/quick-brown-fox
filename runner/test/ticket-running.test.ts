import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ticket } from "@fox/shared";
import { ticketRunning } from "./fixtures/ticket-running.ts";

test("a ticket blocked at its start: the wait's timeout says its status, why it is blocked and the last log lines", async () => {
	const blocked = {
		status: "blocked",
		blocker: { where: "Start", need: "Pre-start sync failed: diverged" },
	} as Ticket;
	const log = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
	await assert.rejects(
		ticketRunning(
			7,
			() => blocked,
			{ Rho: log },
			() => true,
			50,
		),
		(e: Error) => {
			assert.match(e.message, /timed out: ticket 7 running/);
			assert.match(e.message, /^status: blocked$/m);
			assert.match(
				e.message,
				/^blocker: Start: Pre-start sync failed: diverged$/m,
			);
			assert.match(e.message, /^last log lines of Rho:$/m);
			assert.match(e.message, /^ {2}line 40$/m);
			assert.doesNotMatch(e.message, /^ {2}line 1$/m);
			return true;
		},
	);
});
