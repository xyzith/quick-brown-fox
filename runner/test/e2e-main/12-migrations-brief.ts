/**
 * One-time migrations (FOX-76): what a ticket session is told about changes
 * to data or config outside the repo. A module of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { acceptKit, type MainCtx } from "../fixtures/e2e-main.ts";
import { gitRepo } from "../fixtures/util.ts";

export function register(ctx: MainCtx) {
	describe("one-time migrations in the ticket brief (FOX-76)", () => {
		let repo: string;
		const kit = acceptKit(ctx, () => repo);
		let sid: string | undefined;
		before(async () => {
			await ctx.quietNova();
			repo = gitRepo(ctx.listed(join(ctx.tmp, "migrations-brief-repo")));
		});
		after(async () => {
			if (sid) await ctx.device.command("session.close", { sessionId: sid });
		});

		test("a started ticket session's brief says a change to data or config outside the repo that can be written as code goes into a one-time migration (written by the repo's own rules), not a manual step [FOX-76 AC9]", async () => {
			const started = await kit.startTicket("migration brief");
			sid = started.sid;
			const brief = [
				await kit.lastSystemPrompt(sid),
				...(await kit.usersOf(sid)),
			].join("\n");
			const lines = brief
				.split("\n")
				.filter((l) => l.includes("one-time migration"))
				.join("\n");
			assert.match(lines, /this repo's own rules/);
			// FOX-133: the prompt is for any repo, so no Quick Brown Fox file in it.
			assert.doesNotMatch(brief, /\.claude\/rules\/migrations\.md/);
			assert.match(lines, /outside the repo/i);
			assert.match(lines, /manual/i, "set against a manual step");
			assert.match(lines, /\bnot\b/);
			// Decision D1: one-off scripts in production in general, data
			// cleanups included.
			assert.match(lines, /clean/i);
		});
	});
}
