import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import { finishSetup } from "./fixtures/finish-world.ts";
import { refusedBox, refusedUnblock } from "./fixtures/refused-start.ts";
import { cutInSetup, cutoffWorld, holdSetup } from "./fixtures/setup-cutoff.ts";
import {
	blockedWithReason,
	briefedOnce,
	failsAfterSetup,
	newTicketFails,
	setupStartCleanup,
	staysBlocked,
} from "./fixtures/setup-start-fails.ts";
import { breakableRunner, claudeBreaker } from "./fixtures/start-fails.ts";
import { waitFor } from "./fixtures/util.ts";

/** The wait before the one more try: soon, or long enough to repair claude in it. */
const SOON = 1_000;
const REPAIRABLE = 6_000;

before(() => finishSetup("fox-e2e-setup-start-fails-", { web: true }));
afterEach(setupStartCleanup);
after(closeBrowser);

describe("claude cannot be opened after a ticket's worktree setup (FOX-396)", () => {
	test("both tries fail: without a runner restart the ticket is blocked, its page says why, and no claude starts by itself once it could [FOX-396 AC1]", async () => {
		const t = await newTicketFails(SOON);
		await blockedWithReason(t, t.b, t.id);
		await t.b.repair();
		await staysBlocked(t, t.id, 4 * SOON);
	});

	test("claude opens by the second try: it gets the whole ticket with its picture once, the setup does not run again, the ticket stays running with the runner's note [FOX-396 AC2]", async () => {
		const t = await newTicketFails(REPAIRABLE);
		await t.b.repair();
		await briefedOnce(t, t.id);
		assert.equal((await t.ctl.setups()).length, 1, "the setup ran once");
		const events = () => t.w.tickets.events(t.id);
		await waitFor(
			() =>
				events().some(
					(e) =>
						e.kind === "progress" &&
						/^runner:/.test(e.text) &&
						/second|retr(y|ied)|again|once more/i.test(e.text),
				),
			"the runner's note about the second try",
		);
		assert.ok(
			!events().some((e) => e.kind === "status" && /blocked/.test(e.text)),
			"never blocked",
		);
	});

	test("a runner restart cut the setup off, and after the new setup both tries fail: the ticket is blocked and its page says why [FOX-396 AC3]", async () => {
		const c = await cutoffWorld();
		const b = await claudeBreaker(c.w);
		const id = await cutInSetup(c);
		await holdSetup(c.ctl);
		await breakableRunner(c.w, b, SOON);
		await failsAfterSetup(c, b, id, 2);
		await blockedWithReason(c, b, id);
		assert.equal((await c.ctl.setups()).length, 2, "no setup for the retry");
	});

	test("blocked because claude did not open, claude repaired, the owner unblocks it: the ticket runs and claude gets the whole ticket with its picture [FOX-396 AC4]", async () => {
		const t = await newTicketFails(SOON);
		const page = await blockedWithReason(t, t.b, t.id);
		await t.b.repair();
		await refusedBox(page).fill("Claude opens again.");
		await refusedUnblock(page);
		await briefedOnce(t, t.id);
	});
});
