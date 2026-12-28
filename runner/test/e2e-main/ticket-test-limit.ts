/**
 * FOX-124: a ticket session's `ticket test unit|e2e` (with --file too) is
 * killed only at its own limit, TICKET_TEST_TIMEOUT_MS (28 min). Scaled
 * time: the runner here gets a limit of a few seconds (Runner option
 * `ticketTestTimeoutMs`); a script that runs past 20/28 of it but ends
 * before it gives its real counts, one that outlasts it is killed and
 * marked timed out. A module of e2e-main.test.ts (FOX-67); it swaps the
 * shared runner for one with the short limit and puts a plain one back.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import * as ticketRun from "../../src/ticket-run.ts";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { gitRepo, runnerCli, waitFor } from "../fixtures/util.ts";

/** The scaled ticket limit: 28 "minutes" of LIMIT / 28 ms each. */
const LIMIT = 12_000;
/**
 * Past 20 of the 28 scaled minutes, under the limit with seconds to spare
 * (a loaded machine starts bash slowly).
 */
const UNDER = Math.round((LIMIT * 21) / 28);
/** Well past the limit (killed at it, so the margin costs no time). */
const OVER = LIMIT + 10_000;

const QUICK = "runner/test/e2e-quick.test.ts";
const SLOW = "runner/test/e2e-slow.test.ts";

/** The fake scripts: e2e QUICK sleeps UNDER then 2 pass / 1 fail; SLOW and unit sleep OVER. */
const scripts = (id: number) => ({
	".fox/test-e2e": [
		"#!/usr/bin/env bash",
		`files=(${QUICK} ${SLOW})`,
		`if [[ \${1:-} == --list ]]; then printf "%s\\n" "\${files[@]}"; exit 0; fi`,
		'if (( $# )); then files=("$@"); fi',
		`for f in "\${files[@]}"; do`,
		'\tcase "$f" in',
		`\t${QUICK}) sleep ${UNDER / 1000}; echo "ok 1 - quick a [FOX-${id} AC1]"; echo "ok 2 - quick b"; echo "not ok 3 - quick c"; echo "1..3"; echo "# pass 2"; echo "# fail 1"; exit 1 ;;`,
		`\t${SLOW}) sleep ${OVER / 1000}; echo "ok 1 - slow"; echo "1..1"; echo "# pass 1"; echo "# fail 0" ;;`,
		"\tesac",
		"done",
		"",
	].join("\n"),
	".fox/test-unit": [
		"#!/usr/bin/env bash",
		'echo "ok 1 - early"',
		`sleep ${OVER / 1000}`,
		'echo "ok 2 - late"',
		'echo "1..2"',
		'echo "# pass 2"',
		'echo "# fail 0"',
		"",
	].join("\n"),
	[QUICK]: 'import { test } from "node:test";\n',
	[SLOW]: 'import { test } from "node:test";\n',
});

export function register(ctx: MainCtx) {
	describe("ticket test time limit for ticket sessions (FOX-124)", () => {
		let env: Record<string, string>;
		let sessionId: string;
		let id: number;

		before(async () => {
			await ctx.quietNova();
			const short = ctx.makeRunner({
				ticketTestTimeoutMs: LIMIT,
				// Must not be the limit a ticket test runs under.
				dailyTestTimeoutMs: 60_000,
			});
			await ctx.restartTo(short, ctx.device);
			await waitFor(() => ctx.runner.hubConnected, "short runner connected");
			const repo = ctx.listed(join(ctx.tmp, "fox124-limit-repo"));
			const t = ctx.tickets.create(
				{
					title: "FOX-124 test limit",
					repo,
					story: "s",
					acceptance: ["quick"],
					weight: "light",
				},
				"user",
			);
			id = t.id;
			gitRepo(repo, scripts(id));
			await ctx.approve(id);
			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "go",
				ticket: id,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			sessionId = (ack.result as { sessionId: string }).sessionId;
			env = (await sessionInit(ctx.device, sessionId)).foxEnv;
		});
		after(async () => {
			await ctx.device.command("session.close", { sessionId });
			ctx.tickets.setStatusByUser(id, "cancelled");
			await ctx.restartTo(ctx.makeRunner(), ctx.device);
		});

		/** `ticket test …` as the session runs it: its JSON result and how long it took. */
		const ticketTest = async (...args: string[]) => {
			const t0 = performance.now();
			const r = await runnerCli(env, ["ticket", "test", ...args]);
			const ms = performance.now() - t0;
			assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
			return { res: JSON.parse(r.stdout) as Record<string, unknown>, ms };
		};

		test("a ticket session's ticket test is limited to TICKET_TEST_TIMEOUT_MS = 28 min by default [FOX-124 AC5]", () => {
			assert.equal(ticketRun.TICKET_TEST_TIMEOUT_MS, 28 * 60_000);
		});

		test("scaled: ticket test e2e --file of a script that runs past 20/28 of the ticket limit but ends under it gives its real pass/fail counts, not timed out [FOX-124 AC5]", async () => {
			const { res, ms } = await ticketTest("e2e", "--file", QUICK);
			assert.ok(ms >= UNDER, `ran its full ${UNDER}ms (${ms}ms)`);
			assert.equal(res.timedOut, false);
			assert.equal(res.pass, 2);
			assert.equal(res.fail, 1);
			assert.equal(res.ok, false);
			assert.deepEqual(res.criteria, { AC1: "passing" });
		});

		test("scaled: ticket test unit and ticket test e2e --file of a script that outlasts the ticket limit are killed at it and marked timed out [FOX-124 AC5]", async () => {
			for (const args of [["unit"], ["e2e", "--file", SLOW]]) {
				const { res, ms } = await ticketTest(...args);
				assert.equal(res.timedOut, true, `${args.join(" ")} timed out`);
				assert.ok(
					ms >= LIMIT && ms < OVER,
					`${args.join(" ")} killed at the ${LIMIT}ms limit, before the script's ${OVER}ms end (${ms}ms)`,
				);
			}
		});
	});
}
