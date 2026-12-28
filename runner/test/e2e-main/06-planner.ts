/**
 * Planner sessions. A module of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { SessionInfo, SessionInspect } from "@fox/shared";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { runnerCli, waitFor } from "../fixtures/util.ts";

export function register(ctx: MainCtx) {
	const {
		NOVA_NAME,
		OTHER,
		OTHER_NAME,
		REPOS,
		approve,
		listed,
		quietNova,
		startPlanner,
		tickets,
	} = ctx;
	describe("planner sessions", () => {
		// Its approved drafts must stay ready (nothing else running no longer
		// holds auto-start back, #54).
		before(quietNova);
		let repo: string;
		let planner: Awaited<ReturnType<typeof startPlanner>>;
		let draftId: number;
		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = listed(join(ctx.tmp, "plan-repo"));
			await mkdir(repo);
			planner = await startPlanner(repo);
		});
		after(async () => {
			await ctx.device.command("session.close", {
				sessionId: planner.sessionId,
			});
		});

		test("planner runs in a scratch dir with --add-dir, edits denied, a planning prompt; refused with manager or worktree", async () => {
			assert.equal(
				planner.cwd,
				join(ctx.paths.stateDir, "planners", planner.sessionId),
			);
			const at = planner.argv.indexOf("--add-dir");
			assert.deepEqual(planner.argv.slice(at, at + 2), ["--add-dir", repo]);
			for (const t of ["Edit", "Write", "NotebookEdit"])
				assert.ok(planner.argv.includes(t), t);
			const prompt =
				planner.argv[planner.argv.indexOf("--append-system-prompt") + 1];
			assert.match(prompt, /Quick Brown Fox planner session/);
			assert.match(prompt, /Given\/When\/Then/);
			assert.match(prompt, /Never start the work/);
			assert.ok(planner.env.FOX_SESSION_TOKEN);
			assert.equal(planner.env.FOX_TICKET, undefined);
			for (const extra of [
				{ manager: true },
				{ worktree: {} },
				{ manager: true, ticket: 1 },
			]) {
				const ack = await ctx.device.command("session.create", {
					cwd: repo,
					prompt: "x",
					planner: true,
					...extra,
				});
				assert.equal(ack.ok, false, JSON.stringify(extra));
				assert.match(ack.error ?? "", /planner/);
			}
		});

		test("planner prompt: record the draft as soon as there is a first version, tell the id, then update it; no asking first", async () => {
			const prompt =
				planner.argv[planner.argv.indexOf("--append-system-prompt") + 1];
			assert.match(
				prompt,
				/As soon as you have a first version of the story and criteria, record it with ticket draft create right away and tell the owner the ticket id/,
			);
			assert.match(prompt, /Do not ask for permission first/);
			assert.match(prompt, /run ticket draft update ID/);
			assert.doesNotMatch(prompt, /Once the owner agrees/);
		});

		test("planner prompt: keeps questioning, one open decision at a time, until Open questions is empty", async () => {
			const prompt =
				planner.argv[planner.argv.indexOf("--append-system-prompt") + 1];
			assert.match(prompt, /a discussion over many turns, not one answer/);
			assert.match(prompt, /section headed Open questions/);
			assert.match(
				prompt,
				/one or two of the most uncertain open decisions per turn/,
			);
			assert.match(prompt, /gives your recommended answer and why/);
			assert.match(prompt, /End every turn with the next question/);
			assert.match(
				prompt,
				/Planning is done only when Open questions is empty or the owner says it is enough/,
			);
		});

		test("planner prompt: title, story and criteria in the owner's language", async () => {
			const prompt =
				planner.argv[planner.argv.indexOf("--append-system-prompt") + 1];
			assert.match(
				prompt,
				/Write the title, story and criteria in the language the owner uses in this conversation/,
			);
		});

		test("session.list marks a planner", async () => {
			const { sessions } = await ctx.device.request<
				{ sessions: SessionInfo[] },
				"session.list"
			>("session.list", {});
			const s = sessions.find((x) => x.sessionId === planner.sessionId);
			assert.equal(s?.planner, true);
			assert.equal(s?.manager, undefined);
			assert.equal(s?.cwd, planner.cwd);
			const { items } = await ctx.device.request<
				SessionInspect,
				"session.inspect"
			>("session.inspect", { sessionId: planner.sessionId });
			assert.equal(items[0].planner, true);
		});

		test("planner creates a draft with ticket draft create", async () => {
			const changed: number[] = [];
			const off = ctx.device.onTicket((id) => changed.push(id));
			const r = await runnerCli(
				planner.env,
				[
					"ticket",
					"draft",
					"create",
					"--title",
					"Dark mode",
					"--story",
					"-",
					"--criterion",
					"Given dark OS, When I open /admin, Then the page is dark",
					"--criterion",
					"Given the toggle, When I reload, Then the choice stays",
					"--weight",
					"heavy",
				],
				"As the owner I want dark mode so that night use is easier.",
			);
			assert.equal(r.code, 0, r.stderr);
			const out = JSON.parse(r.stdout) as { id: number; status: string };
			draftId = out.id;
			const t = tickets.get(draftId);
			assert.equal(t?.status, "draft");
			assert.equal(t?.title, "Dark mode");
			assert.equal(t?.repo, repo);
			assert.equal(
				t?.story,
				"As the owner I want dark mode so that night use is easier.",
			);
			assert.deepEqual(
				t?.acceptance.map((c) => [c.id, c.text]),
				[
					["AC1", "Given dark OS, When I open /admin, Then the page is dark"],
					["AC2", "Given the toggle, When I reload, Then the choice stays"],
				],
			);
			assert.equal(t?.weight, "heavy");
			assert.deepEqual(t?.sessions, [planner.sessionId]);
			assert.equal(
				tickets.events(draftId)[0].by,
				`session:${planner.sessionId}`,
			);
			await waitFor(
				() => changed.includes(draftId),
				"tickets frame for the draft",
			);
			off();

			// JSON on stdin, with an explicit repo.
			const j = await runnerCli(
				planner.env,
				["ticket", "draft", "create", "-"],
				JSON.stringify({
					title: "Other",
					repo: OTHER,
					story: "S",
					acceptance: ["A"],
					weight: "light",
				}),
			);
			assert.equal(j.code, 0, j.stderr);
			assert.equal(tickets.get(JSON.parse(j.stdout).id)?.repo, OTHER_NAME);
		});

		test("a story naming 前提：#N: the planner is told to put N in dependsOn, and its draft create with --depends-on (or JSON) has it [FOX-21 AC7]", async () => {
			const prompt =
				planner.argv[planner.argv.indexOf("--append-system-prompt") + 1];
			assert.match(
				prompt,
				/whenever a story names a prerequisite ticket \("prerequisite FOX-N", "Prerequisite: FOX-N"[^)]*\), also put N in the draft's dependsOn \(--depends-on N/,
			);
			assert.match(prompt, /"dependsOn":\[N,…\]/);
			const n = draftId;
			const r = await runnerCli(planner.env, [
				"ticket",
				"draft",
				"create",
				"--title",
				"第二步",
				"--story",
				`前提：FOX-${n} 完成\n\n身為擁有者，我想要第二步。`,
				"--criterion",
				"Given 第一步, When 第二步, Then 好",
				"--depends-on",
				String(n),
			]);
			assert.equal(r.code, 0, r.stderr);
			const t = tickets.get(JSON.parse(r.stdout).id);
			assert.equal(t?.status, "draft");
			assert.deepEqual(t?.dependsOn, [n]);
			const j = await runnerCli(
				planner.env,
				["ticket", "draft", "create", "-"],
				JSON.stringify({
					title: "第三步",
					repo,
					story: `前提：#${n}`,
					acceptance: ["A"],
					dependsOn: [n],
				}),
			);
			assert.equal(j.code, 0, j.stderr);
			assert.deepEqual(tickets.get(JSON.parse(j.stdout).id)?.dependsOn, [n]);
			// draft update replaces it; a missing ticket is refused with why.
			const u = await runnerCli(planner.env, [
				"ticket",
				"draft",
				"update",
				String(JSON.parse(j.stdout).id),
				"--depends-on",
				"999999",
			]);
			assert.notEqual(u.code, 0);
			assert.match(u.stderr, /Prerequisite FOX-999999 does not exist/);
		});

		test("the planner's prompt writes tickets as FOX-N: the split rule's 「Prerequisite: FOX-N done」, the prerequisite forms and the id it tells the owner; no #N left [FOX-62 AC3]", async () => {
			const prompt =
				planner.argv[planner.argv.indexOf("--append-system-prompt") + 1];
			assert.match(prompt, /"Prerequisite: FOX-N done"/);
			assert.match(prompt, /\("prerequisite FOX-N", "Prerequisite: FOX-N"/);
			assert.match(prompt, /tell the owner the ticket id \(FOX-N\)/);
			assert.doesNotMatch(prompt, /#N\b/);
			assert.doesNotMatch(prompt, /#\d/);
		});

		test('planner draft create and update take dependsOn as 42, "#42", "FOX-42" or "fox-42" (flags and JSON), and refuse other forms [FOX-62 AC4]', async () => {
			const n = draftId;
			for (const form of [String(n), `#${n}`, `FOX-${n}`, `fox-${n}`]) {
				const r = await runnerCli(planner.env, [
					"ticket",
					"draft",
					"create",
					"--title",
					`前提寫成 ${form}`,
					"--story",
					"S",
					"--criterion",
					"Given a, When b, Then c",
					"--depends-on",
					form,
				]);
				assert.equal(r.code, 0, `${form}: ${r.stderr}`);
				const id = JSON.parse(r.stdout).id;
				assert.deepEqual(tickets.get(id)?.dependsOn, [n], form);
				const j = await runnerCli(
					planner.env,
					["ticket", "draft", "update", String(id), "-"],
					JSON.stringify({ dependsOn: [form] }),
				);
				assert.equal(j.code, 0, `${form} JSON: ${j.stderr}`);
				assert.deepEqual(tickets.get(id)?.dependsOn, [n], `${form} JSON`);
				// The draft's own id may be given as FOX-N too.
				const u = await runnerCli(planner.env, [
					"ticket",
					"draft",
					"update",
					`FOX-${id}`,
					"--depends-on",
					form,
				]);
				assert.equal(u.code, 0, `update FOX-${id}: ${u.stderr}`);
				assert.deepEqual(tickets.get(id)?.dependsOn, [n]);
			}
			for (const bad of [
				`FOX${n}`,
				`N-${n}`,
				`#FOX-${n}`,
				`FOX-${n}a`,
				"FOX-0",
				`FOX--${n}`,
				`ticket ${n}`,
			]) {
				const r = await runnerCli(
					planner.env,
					["ticket", "draft", "create", "-"],
					JSON.stringify({
						title: "bad",
						repo,
						story: "S",
						acceptance: ["A"],
						dependsOn: [bad],
					}),
				);
				assert.notEqual(r.code, 0, bad);
				assert.match(r.stderr, /is not a ticket id/, bad);
			}
		});

		test("planner draft create/update with a repo off the list is refused; listed ones pass [FOX-7 AC3]", async () => {
			const before = tickets.list().length;
			const c = await runnerCli(planner.env, [
				"ticket",
				"draft",
				"create",
				"--title",
				"Off",
				"--story",
				"S",
				"--criterion",
				"Given a, When b, Then c",
				"--repo",
				"/srv/other",
			]);
			assert.notEqual(c.code, 0);
			assert.match(c.stderr, /repo \/srv\/other is not on the repo list/);
			assert.match(c.stderr, /\(fox, other-repo/);
			assert.equal(tickets.list().length, before);
			const u = await runnerCli(planner.env, [
				"ticket",
				"draft",
				"update",
				String(draftId),
				"--repo",
				"/srv/other",
			]);
			assert.notEqual(u.code, 0);
			assert.match(u.stderr, /not on the repo list/);
			assert.notEqual(tickets.get(draftId)?.repo, "/srv/other");
			const ok = await runnerCli(planner.env, [
				"ticket",
				"draft",
				"create",
				"--title",
				"Listed",
				"--story",
				"S",
				"--criterion",
				"Given a, When b, Then c",
				"--repo",
				REPOS[0].path,
			]);
			assert.equal(ok.code, 0, ok.stderr);
			assert.equal(tickets.get(JSON.parse(ok.stdout).id)?.repo, NOVA_NAME);
		});

		test("planner updates its draft; refused once the ticket is ready", async () => {
			const r = await runnerCli(
				planner.env,
				["ticket", "draft", "update", String(draftId), "-"],
				JSON.stringify({
					title: "Dark mode v2",
					acceptance: [
						"Given dark OS, Then dark",
						"Given light OS, Then light",
					],
				}),
			);
			assert.equal(r.code, 0, r.stderr);
			let t = tickets.get(draftId);
			assert.equal(t?.title, "Dark mode v2");
			assert.equal(t?.weight, "heavy");
			assert.deepEqual(
				t?.acceptance.map((c) => c.text),
				["Given dark OS, Then dark", "Given light OS, Then light"],
			);
			assert.equal(JSON.parse(r.stdout).title, "Dark mode v2");
			assert.equal(tickets.events(draftId).at(-1)?.kind, "edited");

			await approve(draftId);
			const late = await runnerCli(planner.env, [
				"ticket",
				"draft",
				"update",
				String(draftId),
				"--title",
				"Too late",
			]);
			assert.notEqual(late.code, 0);
			assert.match(late.stderr, /is ready; only a draft can be updated/);
			t = tickets.get(draftId);
			assert.equal(t?.title, "Dark mode v2");
			assert.equal(t?.status, "ready");
		});

		test("planner cannot start workers, change status or report tests", async () => {
			const refused = async (args: string[], re: RegExp, input?: string) => {
				const r = await runnerCli(planner.env, args, input);
				assert.notEqual(r.code, 0, args.join(" "));
				assert.match(r.stderr, re, args.join(" "));
			};
			await refused(
				["worker", "create", "-"],
				/planner session cannot drive workers/,
				"build it",
			);
			await refused(["worker", "list"], /planner session cannot drive workers/);
			await refused(
				["ticket", "status", "review"],
				/may only create and update ticket drafts.*not status/,
			);
			await refused(
				["ticket", "test", "e2e"],
				/may only create and update ticket drafts.*not test/,
			);
			await refused(
				["ticket", "progress", "hi"],
				/may only create and update ticket drafts/,
			);
			await refused(
				["ticket", "decision", "--what", "w", "--why", "y"],
				/may only create and update ticket drafts/,
			);
			await refused(["ticket", "show"], /may only create and update/);
			// No live planner claude in this list: nothing was started.
			const { sessions } = await ctx.device.request<
				{ sessions: SessionInfo[] },
				"session.list"
			>("session.list", {});
			assert.equal(
				sessions.filter((s) => s.parent === planner.sessionId).length,
				0,
			);
			assert.equal(tickets.get(draftId)?.status, "ready");
			assert.equal(tickets.get(draftId)?.tests.e2e, undefined);

			// ticket draft is for planners only.
			const mgr = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "plan",
				manager: true,
			});
			assert.equal(mgr.ok, true, mgr.error ?? "");
			const mgrId = (mgr.result as { sessionId: string }).sessionId;
			const env = (await sessionInit(ctx.device, mgrId, 10_000)).foxEnv;
			const m = await runnerCli(env, [
				"ticket",
				"draft",
				"create",
				"--title",
				"x",
				"--story",
				"y",
			]);
			assert.notEqual(m.code, 0);
			assert.match(m.stderr, /ticket draft is for planner sessions/);
			await ctx.device.command("session.close", { sessionId: mgrId });
		});
	});

	// The chat box itself (growing, the slash menu) is tested in Chromium:
	// e2e-chat.test.ts. These are the runner's side of it.
}
