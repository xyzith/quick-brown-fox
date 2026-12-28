/**
 * FOX-112: `fox-runner ticket test` answers a session without the output
 * tail when every test passed, keeps it when one failed, and the CLI prints
 * ticket and worker results as one line of JSON. A module of
 * e2e-main.test.ts (FOX-67).
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { controlSocket } from "../../src/paths.ts";
import { ticketCall, workerCall } from "../../src/worker-cli.ts";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { gitRepo, runnerCli, waitFor } from "../fixtures/util.ts";

type Env = Record<string, string>;

/** The runner keeps this much of a failed run's output. */
const KEEP = 4000;

/** Whether `out` is one line of JSON with its trailing newline and nothing else. */
function assertOneLine(out: string, what: string) {
	assert.ok(out.endsWith("\n"), `${what}: ends with a newline`);
	assert.equal(
		out.indexOf("\n"),
		out.length - 1,
		`${what}: one line, got:\n${out.slice(0, 400)}`,
	);
	return JSON.parse(out) as unknown;
}

export function register(ctx: MainCtx) {
	describe("ticket test answers compactly (FOX-112)", () => {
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
		const passing = () =>
			[
				"TAP version 13",
				`ok 1 - compact adds up [FOX-${ticket} AC1]`,
				`ok 2 - compact parses [FOX-${ticket} AC2]`,
				"1..2",
				"# tests 2",
				"# pass 2",
				"# fail 0",
				"",
			].join("\n");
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

		test("a ticket session's fox-runner ticket test unit with every test passing prints ok true, the counts and criteria, and no tail key [FOX-112 AC1]", async () => {
			await nextRun(passing(), 0);
			const r = await cli(env, ["ticket", "test", "unit"]);
			assert.equal(r.code, 0, r.stderr);
			const res = JSON.parse(r.stdout) as Record<string, unknown>;
			assert.equal(res.ok, true);
			assert.equal(res.pass, 2);
			assert.equal(res.fail, 0);
			assert.deepEqual(res.criteria, { AC1: "passing", AC2: "passing" });
			assert.ok(
				!("tail" in res),
				`no tail key, got keys ${Object.keys(res).join(", ")}`,
			);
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

		test("ticket show, ticket progress and ticket test print one line of JSON plus a newline that parses to the same object as the call itself [FOX-112 AC3]", async () => {
			const sock = controlSocket(ctx.paths);
			const token = env.FOX_SESSION_TOKEN;
			const shown = await cli(env, ["ticket", "show"]);
			assert.equal(shown.code, 0, shown.stderr);
			assert.deepEqual(
				assertOneLine(shown.stdout, "ticket show"),
				await ticketCall(sock, token, "show", {}),
			);
			const progress = await cli(env, ["ticket", "progress", "compact note"]);
			assert.equal(progress.code, 0, progress.stderr);
			assertOneLine(progress.stdout, "ticket progress");
			await nextRun(passing(), 0);
			const tested = await cli(env, ["ticket", "test", "unit"]);
			assert.equal(tested.code, 0, tested.stderr);
			const res = assertOneLine(tested.stdout, "ticket test unit") as Record<
				string,
				unknown
			>;
			assert.equal(res.ok, true);
		});

		test("a manager's worker create and worker list print one line of JSON plus a newline that parses to the same object as the call itself [FOX-112 AC3]", async () => {
			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "plan it",
				manager: true,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const mgr = (ack.result as { sessionId: string }).sessionId;
			opened.push(mgr);
			const mgrEnv = (await sessionInit(ctx.device, mgr)).foxEnv;
			const created = await cli(mgrEnv, ["worker", "create", "w"]);
			assert.equal(created.code, 0, created.stderr);
			const w = assertOneLine(created.stdout, "worker create") as {
				sessionId: string;
			};
			opened.push(w.sessionId);
			assert.match(w.sessionId, /^[0-9a-f-]{36}$/);
			const listed = await cli(mgrEnv, ["worker", "list"]);
			assert.equal(listed.code, 0, listed.stderr);
			const got = assertOneLine(listed.stdout, "worker list");
			const want = await workerCall(
				controlSocket(ctx.paths),
				mgrEnv.FOX_SESSION_TOKEN,
				"list",
				{},
			);
			assert.deepEqual(
				(got as { workers: { sessionId: string }[] }).workers.map(
					(x) => x.sessionId,
				),
				(want as { workers: { sessionId: string }[] }).workers.map(
					(x) => x.sessionId,
				),
			);
		});
	});
}
