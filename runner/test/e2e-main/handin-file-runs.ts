/**
 * FOX-124: a ticket hands in on `ticket test e2e --file` runs only; the
 * full e2e is the daily full test's. A module of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { git, gitRepo, runnerCli, waitFor } from "../fixtures/util.ts";

/** A fake .fox/test-e2e: its one file prints a passing test tagged AC1. */
const OWN = "runner/test/e2e-own.test.ts";
const OTHER = "runner/test/e2e-other.test.ts";
const fakeE2e = (id: number) =>
	[
		"#!/usr/bin/env bash",
		'cd "$(dirname "$0")/.."',
		`files=(${OWN} ${OTHER})`,
		`if [[ \${1:-} == --list ]]; then printf "%s\\n" "\${files[@]}"; exit 0; fi`,
		'if (( $# )); then files=("$@"); fi',
		"n=0 pass=0 fail=0",
		`for f in "\${files[@]}"; do`,
		'\tcase "$f" in',
		`\t${OWN}) n=$((n+1)); pass=$((pass+1)); echo "ok $n - own works [FOX-${id} AC1]" ;;`,
		`\t${OTHER}) n=$((n+1)); fail=$((fail+1)); echo "not ok $n - other breaks" ;;`,
		"\tesac",
		"done",
		'echo "1..$n"',
		'echo "# pass $pass"',
		'echo "# fail $fail"',
		"(( fail == 0 ))",
		"",
	].join("\n");

export function register(ctx: MainCtx) {
	const { listed, quietNova, tickets } = ctx;

	describe("hand-in on --file e2e runs; the full e2e is the daily test's (FOX-124)", () => {
		before(quietNova);
		const opened: string[] = [];
		const made: number[] = [];

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
		});
		after(async () => {
			for (const sessionId of opened.reverse())
				await ctx.device.command("session.close", { sessionId });
			for (const id of made)
				if (!["done", "cancelled"].includes(tickets.get(id)?.status ?? ""))
					tickets.setStatusByUser(id, "cancelled");
		});

		test("a feature ticket whose latest e2e is a --file partial run with all its criteria passing hands in with ticket status review, no full e2e record needed [FOX-124 AC3]", async () => {
			await quietNova();
			const scoped = listed(join(ctx.tmp, "fox124-handin-repo"));
			const t = tickets.create(
				{
					title: "FOX-124 hand in on a partial run",
					repo: scoped,
					story: "s",
					acceptance: ["the own file passes"],
					weight: "light",
				},
				"user",
			);
			made.push(t.id);
			gitRepo(scoped, {
				".fox/test-e2e": fakeE2e(t.id),
				[OWN]: 'import { test } from "node:test";\n',
				[OTHER]: 'import { test } from "node:test";\n',
			});
			await ctx.approve(t.id);
			const ack = await ctx.device.command("session.create", {
				cwd: scoped,
				prompt: "go",
				ticket: t.id,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const { sessionId } = ack.result as { sessionId: string };
			opened.push(sessionId);
			const init = await sessionInit(ctx.device, sessionId);
			const env = init.foxEnv;

			// The work, committed in the session's worktree.
			const wt = git(init.cwd, "rev-parse", "--show-toplevel");
			git(wt, "commit", "-q", "--allow-empty", "-m", "the change");

			const run = await runnerCli(env, [
				"ticket",
				"test",
				"e2e",
				"--file",
				OWN,
			]);
			assert.equal(run.code, 0, `${run.stdout}\n${run.stderr}`);
			const rec = tickets.get(t.id)?.tests.e2e as
				| { ok: boolean; files?: string[] }
				| undefined;
			assert.deepEqual(rec?.files, [OWN], "the latest e2e is partial");
			assert.equal(rec?.ok, true);
			assert.equal(tickets.get(t.id)?.acceptance[0].e2e, "passing");

			const r = await runnerCli(env, [
				"ticket",
				"status",
				"review",
				"--subject",
				"add the work",
			]);
			assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
			assert.equal(tickets.get(t.id)?.status, "review");
		});
	});
}
