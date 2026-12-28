/**
 * FOX-78: a `ticket test e2e` run whose only test for a criterion is skipped
 * leaves that criterion's e2e status as it was on the hub (pending here).
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import { controlSocket } from "../../src/paths.ts";
import { ticketCall } from "../../src/worker-cli.ts";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { gitRepo } from "../fixtures/util.ts";

export function register(ctx: MainCtx) {
	describe("skipped tests leave a criterion as it was (FOX-78)", () => {
		test("a runner's ticket test e2e whose only AC1 test is skipped reports AC2's pass to the hub and leaves AC1 pending [FOX-78 AC4]", async () => {
			// Started by hand: auto-start could race this start.
			await ctx.quietNova();
			const repo = ctx.listed(join(ctx.tmp, "skip-tags-repo"));
			const t = ctx.tickets.create(
				{
					title: "Skipped",
					repo,
					story: "s",
					acceptance: ["browser only", "runs anywhere"],
				},
				"user",
			);
			gitRepo(repo, {
				"fake.e2e.ts": "\n",
				".fox/test-e2e": [
					'if [ "$1" = --list ]; then echo fake.e2e.ts; exit 0; fi',
					'echo "TAP version 13"',
					`echo "ok 1 - browser page [FOX-${t.id} AC1] # SKIP no browser"`,
					`echo "ok 2 - protocol [FOX-${t.id} AC2]"`,
					'echo "1..2"',
					'echo "# pass 1"',
					'echo "# fail 0"',
					'echo "# skipped 1"',
					"exit 0",
					"",
				].join("\n"),
			});
			await ctx.approve(t.id);
			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "go",
				ticket: t.id,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const { sessionId } = ack.result as { sessionId: string };
			try {
				const init = await sessionInit(ctx.device, sessionId);
				const run = (await ticketCall(
					controlSocket(ctx.paths),
					init.foxEnv.FOX_SESSION_TOKEN,
					"test",
					{ kind: "e2e", files: ["fake.e2e.ts"] },
				)) as { criteria: Record<string, string> };
				assert.deepEqual(run.criteria, { AC2: "passing" });
				// The hub got the report (AC2 recorded) and kept AC1 pending.
				assert.deepEqual(
					ctx.tickets.get(t.id)?.acceptance.map((c) => c.e2e),
					["pending", "passing"],
				);
			} finally {
				await ctx.device.command("session.close", { sessionId });
			}
		});
	});
}
