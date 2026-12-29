/**
 * FOX-112: `fox-runner ticket test` keeps the output's tail when a test
 * failed. A module of e2e-main.test.ts (FOX-67).
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { gitRepo, runnerCli, waitFor } from "../fixtures/util.ts";

type Env = Record<string, string>;

/** The runner keeps this much of a failed run's output. */
const KEEP = 4000;

export function register(ctx: MainCtx) {
	describe("ticket test keeps a failure's output (FOX-112)", () => {
		let repo: string;
		let ticket: number;
		let outFile: string;
		let codeFile: string;
		let env: Env;
		const opened: string[] = [];

		/** What the repo's .fox/test-unit prints next, and its exit code. */
		const nextRun = async (out: string, code: number) => {
			await writeFile(outFile, out);
			await writeFile(codeFile, `${code}\n`);
		};
		const FAIL_MSG = "compact-expected-message-41d9";
		/** Over KEEP characters; the failure's detail at the end. */
		const failing = () =>
			[
				"TAP version 13",
				...Array.from(
					{ length: 200 },
					(_, i) => `ok ${i + 1} - compact noise case number ${i}`,
				),
				`not ok 201 - compact breaks [FOX-${ticket} AC2]`,
				"  ---",
				`  error: '${FAIL_MSG}'`,
				"  stack: |-",
				"    at compact (/srv/x/a.test.ts:3:9)",
				"  ...",
				"1..201",
				"# tests 201",
				"# pass 200",
				"# fail 1",
				"",
			].join("\n");
		const cli = (e: Env, args: string[]) => runnerCli(e, args);

		before(async () => {
			await ctx.quietNova();
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			outFile = join(ctx.tmp, "compact-test-out.txt");
			codeFile = join(ctx.tmp, "compact-test-code.txt");
			repo = ctx.listed(join(ctx.tmp, "compact-test-repo"));
			gitRepo(repo, {
				".fox/test-unit": `#!/usr/bin/env bash\ncat ${JSON.stringify(outFile)}\nexit "$(cat ${JSON.stringify(codeFile)})"\n`,
			});
			const t = ctx.tickets.create(
				{
					title: "Compact test result",
					repo,
					story: "s",
					acceptance: ["passes", "fails"],
					weight: "light",
				},
				"user",
			);
			ticket = t.id;
			await ctx.approve(ticket);
			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "go",
				ticket,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const { sessionId } = ack.result as { sessionId: string };
			opened.push(sessionId);
			env = (await sessionInit(ctx.device, sessionId)).foxEnv;
		});
		after(async () => {
			for (const sessionId of opened)
				await ctx.device.command("session.close", { sessionId });
		});

		test("a ticket test unit with a failing test keeps tail: the output's last 4000 characters, the failure's name and message in it [FOX-112 AC2]", async () => {
			const out = failing();
			assert.ok(out.length > KEEP, `output is ${out.length} characters`);
			await nextRun(out, 1);
			const r = await cli(env, ["ticket", "test", "unit"]);
			assert.equal(r.code, 0, r.stderr);
			const res = JSON.parse(r.stdout) as Record<string, unknown>;
			assert.equal(res.ok, false);
			assert.equal(res.fail, 1);
			// FOX-125: the failures' TAP blocks come first, then the output's end.
			const tail = String(res.tail);
			assert.ok(tail.length <= KEEP, `tail is ${tail.length} characters`);
			assert.ok(tail.endsWith(out.slice(-1000)), "ends with the output's end");
			assert.match(String(res.tail), /not ok 201 - compact breaks/);
			assert.ok(String(res.tail).includes(FAIL_MSG), "failure message");
		});
	});
}
