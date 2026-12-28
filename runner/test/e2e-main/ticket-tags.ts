/**
 * FOX-67: `ticket test e2e` counts only the current ticket's [FOX-N ACn]
 * tags, and a ticket session is told the tag and where new e2e tests go.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { controlSocket } from "../../src/paths.ts";
import { ticketCall } from "../../src/worker-cli.ts";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { ticketPromptOf } from "../fixtures/phase-docs.ts";
import { gitRepo } from "../fixtures/util.ts";

export function register(ctx: MainCtx) {
	describe("ticket tags carry the ticket: [FOX-N ACn] (FOX-67)", () => {
		/** Starts a ticket on a fresh repo whose test-e2e prints `tap`. */
		async function startTagged(name: string, tap: (id: number) => string) {
			// Started by hand: another module may have left auto-start on, and
			// the scheduler would race this start for the approved ticket.
			await ctx.quietNova();
			const repo = ctx.listed(join(ctx.tmp, name));
			const t = ctx.tickets.create(
				{
					title: "Tagged",
					repo,
					story: "s",
					acceptance: ["first", "second"],
				},
				"user",
			);
			// The runner runs the committed script in the session's worktree.
			gitRepo(repo, {
				".fox/test-e2e": `if [ "$1" = --list ]; then echo fake.e2e.ts; exit 0; fi\n${tap(t.id)}`,
				"fake.e2e.ts": "\n",
			});
			await ctx.approve(t.id);
			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "go",
				ticket: t.id,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const { sessionId } = ack.result as { sessionId: string };
			const init = await sessionInit(ctx.device, sessionId);
			return { t, sessionId, init };
		}

		test("FOX-7's run of a test-e2e printing ok for FOX-7 AC1, not ok for FOX-8 AC1 and ok for a bare AC2 tag: FOX-7's AC1 passes, AC2 has no result, FOX-8's failure does not count [FOX-67 AC6]", async () => {
			const { t, sessionId, init } = await startTagged("tags-repo", (id) =>
				[
					`echo "ok 1 - dark page [FOX-${id} AC1]"`,
					`echo "not ok 2 - another ticket's [FOX-${id + 1000} AC1]"`,
					'echo "ok 3 - untagged by ticket [AC2]"',
					'echo "# pass 2"',
					'echo "# fail 1"',
					"exit 1",
					"",
				].join("\n"),
			);
			try {
				const run = (await ticketCall(
					controlSocket(ctx.paths),
					init.foxEnv.FOX_SESSION_TOKEN,
					"test",
					{ kind: "e2e", files: ["fake.e2e.ts"] },
				)) as { criteria: Record<string, string> };
				assert.deepEqual(run.criteria, { AC1: "passing" });
				assert.deepEqual(
					ctx.tickets.get(t.id)?.acceptance.map((c) => c.e2e),
					["passing", "pending"],
				);
			} finally {
				await ctx.device.command("session.close", { sessionId });
			}
		});

		test("a started ticket's system prompt and brief say [FOX-<id> ACn] and new e2e tests in new files; AGENTS.md says where (an e2e-main/ module or e2e-<topic>.test.ts, shared helpers in runner/test/fixtures/) and asks no retagging [FOX-67 AC8]", async () => {
			const { t, sessionId, init } = await startTagged(
				"brief-repo",
				() => "exit 0\n",
			);
			try {
				const prompt = ticketPromptOf(init.argv);
				const brief = await ctx.firstUserOf(sessionId);
				const tag = `[FOX-${t.id} AC1]`;
				assert.ok(prompt.includes(tag), "prompt names the tag");
				assert.ok(brief.includes(tag), "brief names the tag");
				const agents = await readFile(
					new URL("../../../AGENTS.md", import.meta.url),
					"utf8",
				);
				// FOX-80: the prompt serves any repo, so the paths are only in
				// Quick Brown Fox's AGENTS.md.
				assert.ok(prompt.includes("never add"), "prompt: never add");
				for (const needle of [
					"runner/test/e2e-main/",
					"runner/test/e2e-<topic>.test.ts",
					"runner/test/fixtures/",
					"never add",
				])
					assert.ok(agents.includes(needle), `AGENTS.md: ${needle}`);
				assert.match(agents, /\[FOX-N ACn\]/);
				assert.doesNotMatch(agents, /retag/i);
				const rules = await readFile(
					new URL("../../../.claude/rules/tests.md", import.meta.url),
					"utf8",
				);
				assert.doesNotMatch(rules, /retag/i);
			} finally {
				await ctx.device.command("session.close", { sessionId });
			}
		});
	});
}
