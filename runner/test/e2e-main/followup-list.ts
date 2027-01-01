/**
 * Who may change a followup (FOX-362): only the triage session of its own
 * repo grades, merges or closes one, and only the owner calls it acceptable.
 * A module of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { gitRepo, runnerCli, waitFor, withSync } from "../fixtures/util.ts";

type Env = Record<string, string>;
type Severity = "severe" | "later";
/** A row of `ticket followup list`. */
interface Row {
	ref: string;
	title: string;
	note: string;
	severity?: Severity;
	effect?: string;
	status: string;
	tickets: string[];
	convertedTo?: string | number;
}

export function register(ctx: MainCtx) {
	const { approve, listed, quietNova, tickets } = ctx;

	describe("followups over all tickets (FOX-362)", () => {
		before(quietNova);
		let repo: string;
		let otherRepo: string;
		/** Two running tickets of `repo`, each with its session. */
		const crew: { id: number; env: Env }[] = [];
		const opened: string[] = [];

		/** Starts a session with `extra` in its session.create; resolves with its env. */
		const start = async (cwd: string, extra: Record<string, unknown>) => {
			const ack = await ctx.device.command("session.create", {
				cwd,
				prompt: "go",
				...extra,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const { sessionId } = ack.result as { sessionId: string };
			opened.push(sessionId);
			return (await sessionInit(ctx.device, sessionId)).foxEnv;
		};
		const make = (title: string, inRepo: string) =>
			tickets.create(
				{ title, repo: inRepo, story: "s", acceptance: ["a"], weight: "light" },
				"user",
			).id;

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			// On the runner's own list too: a triage session needs a listed repo.
			const both = (name: string) => {
				const path = withSync(gitRepo(listed(join(ctx.tmp, name))));
				ctx.REPOS.push({ name: path, path });
				return path;
			};
			repo = both("followup-list-repo");
			otherRepo = both("followup-triage-repo");
			for (let i = 0; i < 2; i++) {
				const id = make(`Followup reporter ${i}`, repo);
				await approve(id);
				crew.push({ id, env: await start(repo, { ticket: id }) });
			}
		});
		after(async () => {
			ctx.REPOS.splice(-2);
			for (const sessionId of opened)
				await ctx.device.command("session.close", {
					sessionId,
					interrupt: true,
				});
		});

		/** Why the CLI refused: its first line, without the usage after it (which names every flag). */
		const why = (r: { stderr: string }) => r.stderr.trim().split("\n")[0];
		const cli = (env: Env, ...args: string[]) =>
			runnerCli(env, ["ticket", "followup", ...args]);
		const ok = async (env: Env, ...args: string[]) => {
			const r = await cli(env, ...args);
			assert.equal(r.code, 0, `ticket followup ${args.join(" ")}: ${why(r)}`);
			return r.stdout;
		};
		const list = async (env: Env, ...args: string[]) =>
			JSON.parse(await ok(env, "list", ...args)) as Row[];
		/** Followup `ref` as the list has it, whatever its status. */
		const row = async (ref: string) => {
			const all = await list(crew[0].env, "--status", "all", "--repo", "all");
			const r = all.find((x) => x.ref === ref);
			assert.ok(r, `${ref} is listed`);
			return r;
		};
		/** crew[n]'s session records a followup; resolves with its ref. */
		const record = async (n: number, title: string, severity: Severity) => {
			const { id, env } = crew[n];
			await ok(
				env,
				...["--title", title, "--note", `seen in ${title}`],
				...["--severity", severity, "--effect", `effect of ${title}`],
			);
			return `FOX-${id}/${tickets.get(id)?.followups.at(-1)?.id}`;
		};

		test("a ticket session, a planner and another repo's triage session cannot lower, merge or close a followup, and it stays as it was [FOX-362 AC7]", async () => {
			const ref = await record(0, "Moose breaks signing", "severe");
			const into = await record(0, "Moose other finding", "severe");
			const own = make("Moose draft of the owner", repo);
			const stored = () =>
				JSON.stringify(
					[ref, into].map((r) =>
						tickets
							.get(crew[0].id)
							?.followups.find((f) => f.id === r.split("/")[1]),
					),
				);
			const was = { row: await row(ref), stored: stored() };
			const grade = ["grade", ref, "--severity", "later", "--effect", "none"];
			const writes = [
				grade,
				["merge", ref, "--into", into, "--reason", "r"],
				["fixed", ref, "--reason", "r"],
				["acceptable", ref],
			];
			const again = ["seen", ref, "--note", "n"];
			const planner = await start(repo, { planner: true });
			const triage = await start(repo, { triage: true });
			const who: [string, Env, string[][]][] = [
				// The ticket that recorded it, and another one.
				["its ticket", crew[0].env, writes],
				[
					"a ticket",
					crew[1].env,
					[...writes, [...again, "--severity", "later"]],
				],
				["a planner", planner, [...writes, again]],
				[
					"another repo's triage",
					await start(otherRepo, { triage: true }),
					[...writes, again],
				],
				// Acceptable is the owner's alone.
				["its repo's triage", triage, [["acceptable", ref]]],
			];
			for (const [name, env, tries] of who)
				for (const args of tries) {
					const r = await cli(env, ...args);
					assert.notEqual(r.code, 0, `${name}: ${args.join(" ")} refused`);
					// Refused for who asks, not for how it was written.
					if (args[0] !== "acceptable")
						assert.doesNotMatch(why(r), /^(missing|usage|$)/i, name);
					assert.deepEqual(await row(ref), was.row, `${name}: ${args[0]}`);
					assert.equal(stored(), was.stored, `${name}: ${args[0]}`);
				}
			// A planner ties a followup only to a draft of its own.
			const tie = await runnerCli(planner, [
				...["ticket", "draft", "update", String(own), "--followup", ref],
			]);
			assert.notEqual(tie.code, 0);
			assert.deepEqual(await row(ref), was.row);
			// The same command from its own repo's triage session is fine.
			await ok(triage, ...grade);
			assert.equal((await row(ref)).severity, "later");
		});
	});
}
