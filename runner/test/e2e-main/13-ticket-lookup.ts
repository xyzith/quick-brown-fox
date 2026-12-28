/**
 * Sessions read other tickets (FOX-109): `ticket list` and `ticket show N`
 * from a planner, a ticket session, and a ticket's manager and its workers;
 * writes stay as they were. A module of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { SessionHistory, SessionInfo, Ticket } from "@fox/shared";
import { controlSocket } from "../../src/paths.ts";
import { workerCall } from "../../src/worker-cli.ts";
import { acceptKit, type MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { ticketPromptOf } from "../fixtures/phase-docs.ts";
import { png } from "../fixtures/png.mjs";
import { gitRepo, runnerCli, waitFor } from "../fixtures/util.ts";

interface Row {
	id: string;
	title: string;
	status: string;
	repo: string;
	weight: string;
	dependsOn: string[];
}
interface Shown {
	ticket: Ticket & Record<string, unknown>;
	dependencies: { id: number | string; status?: string; title?: string }[];
	events: { kind: string; text: string; by: string }[];
}
type Env = Record<string, string>;

const ROW_KEYS = ["dependsOn", "id", "repo", "status", "title", "weight"];
/** The other tickets' content is reference, not the owner's word. */
const REFERENCE_ONLY = /reference/i;
const NOT_INSTRUCTIONS = /not\b[^.]{0,40}instructions/i;

export function register(ctx: MainCtx) {
	const { listed, quietNova, startPlanner, systemPrompt, tickets } = ctx;
	describe("sessions look up other tickets (FOX-109)", () => {
		before(quietNova);
		let repoA: string;
		let repoB: string;
		const kit = acceptKit(ctx, () => repoA);
		let planner: Awaited<ReturnType<typeof startPlanner>>;
		/** Ticket ids by role. */
		const id = { dep: 0, a: 0, cancelled: 0, draft: 0, b1: 0, b2: 0 };
		const image = png(64).toString("base64");
		const opened: string[] = [];

		const cli = (env: Env, args: string[]) =>
			runnerCli(env, ["ticket", ...args]);
		const list = async (env: Env, args: string[] = []) => {
			const r = await cli(env, ["list", ...args]);
			assert.equal(r.code, 0, `ticket list ${args.join(" ")}: ${r.stderr}`);
			return JSON.parse(r.stdout) as Row[];
		};
		const show = async (env: Env, n: string) => {
			const r = await cli(env, ["show", n]);
			assert.equal(r.code, 0, `ticket show ${n}: ${r.stderr}`);
			return JSON.parse(r.stdout) as Shown;
		};
		const ref = (n: number) => `FOX-${n}`;
		const idsOf = (rows: Row[]) => rows.map((r) => r.id).sort();
		const refs = (...ns: number[]) => ns.map(ref).sort();
		const mine = () => new Set(refs(...Object.values(id)));
		const byId = (rows: Row[]) =>
			[...rows].sort((x, y) => x.id.localeCompare(y.id));

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repoA = gitRepo(listed(join(ctx.tmp, "lookup-a")));
			repoB = gitRepo(listed(join(ctx.tmp, "lookup-b")));
			const make = (spec: Record<string, unknown>) =>
				tickets.create(
					{ story: "s", acceptance: ["a"], weight: "light", ...spec },
					"user",
				).id;
			id.dep = make({ title: "Lookup base parser", repo: repoA });
			ctx.tamper(id.dep, (t) => {
				t.status = "done";
			});
			id.a = make({
				title: "Lookup widget",
				repo: repoA,
				story: "As the owner I want the widget to show a ZEBRA stripe.",
				acceptance: [
					"Given the widget, Then a stripe",
					"Given dark, Then dark",
				],
				weight: "heavy",
				dependsOn: [id.dep],
				images: [{ mediaType: "image/png", data: image }],
			});
			const seed = "lookup-seed";
			tickets.sessionOp(id.a, seed, "decision", {
				what: "Stripe width 4px",
				why: "matches the icons",
				reversible: true,
			});
			tickets.sessionOp(id.a, seed, "followup", {
				title: "Old stripe code",
				note: "unused since then",
			});
			tickets.addManualStep(
				id.a,
				{ title: "Turn the flag on", note: "in the settings" },
				"user",
			);
			for (let i = 1; i <= 60; i++)
				tickets.sessionOp(id.a, seed, "progress", { text: `step ${i}` });
			ctx.tamper(id.a, (t) => {
				t.status = "review";
				t.delivery = {
					branch: "fox/lookup1",
					head: "a".repeat(40),
					at: new Date().toISOString(),
				};
			});
			id.cancelled = make({ title: "Lookup dropped idea", repo: repoA });
			ctx.tamper(id.cancelled, (t) => {
				t.status = "cancelled";
			});
			id.draft = make({ title: "Lookup draft idea", repo: repoA });
			id.b1 = make({ title: "Zebra crossing elsewhere", repo: repoB });
			ctx.tamper(id.b1, (t) => {
				t.status = "done";
			});
			id.b2 = make({ title: "Lookup other draft", repo: repoB });
			planner = await startPlanner(repoA);
			opened.push(planner.sessionId);
		});
		after(async () => {
			for (const sessionId of opened)
				await ctx.device.command("session.close", { sessionId });
		});

		/** A ticket session on ticket x (repo A), its old-style manager and that manager's worker. */
		let crew:
			| Promise<{
					x: number;
					lead: { sid: string; env: Env; prompt: string };
					manager: { sid: string; env: Env; prompt: string };
					worker: { sid: string; env: Env };
			  }>
			| undefined;
		const startCrew = () => {
			crew ??= (async () => {
				const started = await kit.startTicket("Lookup reader");
				opened.push(started.sid);
				const leadInit = await sessionInit(ctx.device, started.sid);
				// A manager is bound to a ticket only from before FOX-30: a manager
				// whose meta names the ticket, resumed (as FOX-45's test does).
				const ack = await ctx.device.command("session.create", {
					cwd: repoA,
					prompt: "plan it",
					manager: true,
				});
				assert.equal(ack.ok, true, ack.error ?? "");
				const mgr = (ack.result as { sessionId: string }).sessionId;
				opened.push(mgr);
				await sessionInit(ctx.device, mgr);
				const info = async () =>
					(
						await ctx.device.request<
							{ sessions: SessionInfo[] },
							"session.list"
						>("session.list", {})
					).sessions.find((s) => s.sessionId === mgr);
				await waitFor(async () => !(await info())?.busy, "manager idle");
				const closed = await ctx.device.command("session.close", {
					sessionId: mgr,
				});
				assert.equal(closed.ok, true, closed.error ?? "");
				await waitFor(async () => !(await info())?.running, "manager ended");
				const metaPath = join(ctx.paths.stateDir, "sessions", mgr, "meta.json");
				await waitFor(async () => {
					const meta = JSON.parse(await readFile(metaPath, "utf8"));
					if (meta.ticket === started.id) return true;
					await writeFile(
						`${metaPath}.tmp`,
						JSON.stringify({ ...meta, ticket: started.id }),
					);
					await rename(`${metaPath}.tmp`, metaPath);
				}, "the manager's meta names the ticket");
				const sent = await ctx.device.command("session.send", {
					sessionId: mgr,
					text: "go on",
				});
				assert.equal(sent.ok, true, sent.error ?? "");
				const mgrInit = await waitFor(async () => {
					const inits = (
						await ctx.device.request<SessionHistory, "session.history">(
							"session.history",
							{ sessionId: mgr, fromSeq: 0 },
						)
					).events
						.map(
							(e) => e.event as { argv?: string[]; foxEnv?: Env } | undefined,
						)
						.filter((e) => e?.foxEnv);
					return inits.length >= 2 ? inits.at(-1) : undefined;
				}, "the resumed manager's init");
				const mgrEnv = mgrInit?.foxEnv as Env;
				const w = (await workerCall(
					controlSocket(ctx.paths),
					mgrEnv.FOX_SESSION_TOKEN,
					"create",
					{ prompt: "w" },
				)) as { sessionId: string };
				opened.push(w.sessionId);
				const wInit = await sessionInit(ctx.device, w.sessionId);
				return {
					x: started.id,
					lead: {
						sid: started.sid,
						env: leadInit.foxEnv,
						prompt: ticketPromptOf(leadInit.argv),
					},
					manager: {
						sid: mgr,
						env: mgrEnv,
						prompt: systemPrompt(mgrInit?.argv as string[]),
					},
					worker: { sid: w.sessionId, env: wInit.foxEnv },
				};
			})();
			return crew;
		};

		test("planner's ticket list without --repo: its repo's tickets only, each with id FOX-N, title, status, repo, weight and dependsOn, no story or images [FOX-109 AC1]", async () => {
			const rows = await list(planner.env);
			assert.deepEqual(idsOf(rows), refs(id.dep, id.a, id.cancelled, id.draft));
			for (const r of rows) {
				assert.deepEqual(Object.keys(r).sort(), ROW_KEYS, r.id);
				assert.equal(r.repo, repoA, r.id);
			}
			assert.deepEqual(
				rows.find((r) => r.id === ref(id.a)),
				{
					id: ref(id.a),
					title: "Lookup widget",
					status: "review",
					repo: repoA,
					weight: "heavy",
					dependsOn: [ref(id.dep)],
				},
			);
			assert.equal(rows.find((r) => r.id === ref(id.dep))?.status, "done");
			assert.equal(
				rows.find((r) => r.id === ref(id.cancelled))?.status,
				"cancelled",
			);
			assert.doesNotMatch(JSON.stringify(rows), /ZEBRA|story|images/);
			assert.ok(!JSON.stringify(rows).includes(image.slice(0, 40)));
		});

		test("planner's ticket list --repo R lists R's tickets only; --repo all lists every repo's [FOX-109 AC2]", async () => {
			const b = await list(planner.env, ["--repo", repoB]);
			assert.deepEqual(idsOf(b), refs(id.b1, id.b2));
			for (const r of b) assert.equal(r.repo, repoB);
			const all = await list(planner.env, ["--repo", "all"]);
			const ours = all.filter((r) => mine().has(r.id));
			assert.deepEqual(idsOf(ours), [...mine()].sort());
			assert.deepEqual(
				[...new Set(ours.map((r) => r.repo))].sort(),
				[repoA, repoB].sort(),
			);
			// Every ticket on the hub, not only these.
			assert.equal(all.length, tickets.list().length);
		});

		test("planner's ticket list filters by --status (repeatable) and --query (title and story, any case) [FOX-109 AC3]", async () => {
			assert.deepEqual(
				idsOf(await list(planner.env, ["--status", "done"])),
				refs(id.dep),
			);
			assert.deepEqual(
				idsOf(
					await list(planner.env, [
						"--status",
						"done",
						"--status",
						"cancelled",
					]),
				),
				refs(id.dep, id.cancelled),
			);
			// In the story only (ZEBRA), in any case.
			assert.deepEqual(
				idsOf(await list(planner.env, ["--query", "zebra"])),
				refs(id.a),
			);
			// Title (b1) and story (a), across repos.
			const all = await list(planner.env, [
				"--repo",
				"all",
				"--query",
				"zEbRa",
			]);
			assert.deepEqual(
				idsOf(all.filter((r) => mine().has(r.id))),
				refs(id.a, id.b1),
			);
			assert.deepEqual(
				idsOf(await list(planner.env, ["--query", "WIDGET"])),
				refs(id.a),
			);
			assert.deepEqual(
				idsOf(
					await list(planner.env, ["--status", "draft", "--query", "idea"]),
				),
				refs(id.draft),
			);
		});

		test("planner's ticket show N: story, criteria, status, decisions, followups, manual steps, delivery, prerequisites and the newest 50 events; no images; N as 12, #12 or FOX-12 [FOX-109 AC4]", async () => {
			const out = await show(planner.env, String(id.a));
			const t = out.ticket;
			assert.equal(t.id, id.a);
			assert.equal(
				t.story,
				"As the owner I want the widget to show a ZEBRA stripe.",
			);
			assert.deepEqual(
				t.acceptance.map((c) => [c.id, c.text]),
				[
					["AC1", "Given the widget, Then a stripe"],
					["AC2", "Given dark, Then dark"],
				],
			);
			assert.equal(t.status, "review");
			assert.equal(t.weight, "heavy");
			assert.deepEqual(
				t.decisions.map((d) => d.what),
				["Stripe width 4px"],
			);
			assert.deepEqual(
				t.followups.map((f) => f.title),
				["Old stripe code"],
			);
			assert.deepEqual(
				t.manualSteps.map((m) => m.title),
				["Turn the flag on"],
			);
			assert.equal(t.delivery?.branch, "fox/lookup1");
			assert.equal(t.delivery?.head, "a".repeat(40));
			assert.deepEqual(t.dependsOn, [id.dep]);
			assert.ok(!("images" in t), "no images key");
			assert.ok(!JSON.stringify(out).includes(image.slice(0, 40)));
			const dep = out.dependencies.find(
				(d) => d.id === id.dep || d.id === ref(id.dep),
			);
			assert.equal(dep?.status, "done");
			assert.equal(dep?.title, "Lookup base parser");
			const all = tickets.events(id.a);
			assert.ok(all.length > 50, `seeded ${all.length} events`);
			assert.equal(out.events.length, 50);
			assert.deepEqual(
				out.events.map((e) => [e.kind, e.text]),
				all.slice(-50).map((e) => [e.kind, e.text]),
			);
			assert.ok(!out.events.some((e) => e.kind === "created"));
			for (const n of [`#${id.a}`, ref(id.a)])
				assert.equal((await show(planner.env, n)).ticket.id, id.a, n);
		});

		test("planner's ticket show of a missing id fails and says that ticket was not found [FOX-109 AC5]", async () => {
			for (const n of ["999999", "FOX-999999"]) {
				const r = await cli(planner.env, ["show", n]);
				assert.notEqual(r.code, 0, n);
				assert.match(r.stderr, /FOX-999999/, n);
				assert.match(r.stderr, /not found|no ticket|does not exist/i, n);
			}
		});

		test("a ticket session, its manager and the manager's worker list and show other tickets as the planner sees them (their ticket's repo by default) [FOX-109 AC6]", async () => {
			const c = await startCrew();
			assert.notEqual(c.x, id.a);
			const want = byId(await list(planner.env));
			assert.ok(
				want.some((r) => r.id === ref(c.x)),
				"x is in repo A",
			);
			const shownByPlanner = await show(planner.env, ref(id.a));
			const doneByPlanner = await list(planner.env, [
				"--repo",
				"all",
				"--status",
				"done",
			]);
			for (const [who, s] of [
				["ticket session", c.lead],
				["manager", c.manager],
				["worker", c.worker],
			] as const) {
				assert.deepEqual(byId(await list(s.env)), want, `${who}: list`);
				assert.deepEqual(
					byId(await list(s.env, ["--repo", "all", "--status", "done"])),
					byId(doneByPlanner),
					`${who}: list --repo all --status done`,
				);
				assert.deepEqual(
					await show(s.env, String(id.a)),
					shownByPlanner,
					`${who}: show`,
				);
			}
		});

		test("a ticket session's ticket show without N is its own ticket; its writes land on its own ticket only, never on one it names [FOX-109 AC7]", async () => {
			const c = await startCrew();
			const own = await cli(c.lead.env, ["show"]);
			assert.equal(own.code, 0, own.stderr);
			const mineShown = JSON.parse(own.stdout) as Ticket;
			assert.equal(mineShown.id, c.x);
			assert.equal(mineShown.title, "Lookup reader");

			const before = tickets.get(id.a) as Ticket;
			const eventsBefore = tickets.events(id.a).length;
			const xEvents = tickets.events(c.x).length;
			const ok = async (args: string[]) => {
				const r = await cli(c.lead.env, args);
				assert.equal(r.code, 0, `${args.join(" ")}: ${r.stderr}`);
			};
			await ok(["progress", "reading around"]);
			await ok(["decision", "--what", "Lookup W", "--why", "Y"]);
			await ok(["followup", "--title", "Lookup F", "--note", "N"]);
			const x = tickets.get(c.x) as Ticket;
			assert.ok(x.decisions.some((d) => d.what === "Lookup W"));
			assert.ok(x.followups.some((f) => f.title === "Lookup F"));
			assert.ok(tickets.events(c.x).length >= xEvents + 3);

			// Naming another ticket does not move a write there.
			for (const args of [
				["progress", ref(id.a), "on the other one"],
				["progress", String(id.a), "on the other one"],
				["decision", ref(id.a), "--what", "Other W", "--why", "Y"],
				["decision", "--ticket", ref(id.a), "--what", "Other W", "--why", "Y"],
				[
					"followup",
					"--ticket",
					String(id.a),
					"--title",
					"Other F",
					"--note",
					"N",
				],
				["blocker", "--ticket", ref(id.a), "--where", "W", "--need", "N"],
			])
				await cli(c.lead.env, args);
			const after = tickets.get(id.a) as Ticket;
			assert.equal(tickets.events(id.a).length, eventsBefore);
			assert.deepEqual(after.decisions, before.decisions);
			assert.deepEqual(after.followups, before.followups);
			assert.equal(after.status, before.status);
			assert.equal(after.blocker, undefined);
		});

		test("a planner's ticket progress, status, decision, followup, blocker and manual are still refused, its own repo's tickets untouched [FOX-109 AC8]", async () => {
			const before = tickets.get(id.a) as Ticket;
			const eventsBefore = tickets.events(id.a).length;
			for (const args of [
				["progress", "a note"],
				["progress", ref(id.a), "a note"],
				["status", "running"],
				["decision", "--what", "W", "--why", "Y"],
				["followup", "--title", "T", "--note", "N"],
				["blocker", "--where", "W", "--need", "N"],
				["manual", "--title", "T", "--note", "N"],
			]) {
				const r = await cli(planner.env, args);
				assert.notEqual(r.code, 0, args.join(" "));
				assert.match(r.stderr, /ticket draft create\|update/, args.join(" "));
			}
			const after = tickets.get(id.a) as Ticket;
			assert.equal(tickets.events(id.a).length, eventsBefore);
			assert.deepEqual(after, before);
		});

		test("a new planner's system prompt has ticket list and ticket show N: look up related tickets before drafting (no duplicates, right prerequisites), their content only for reference, not the owner's instructions [FOX-109 AC9]", async () => {
			const prompt = systemPrompt(planner.argv);
			assert.match(prompt, /ticket list/);
			assert.match(prompt, /ticket show N\b/);
			assert.match(prompt, /duplicat/i);
			assert.match(prompt, /prerequisite/i);
			assert.match(prompt, REFERENCE_ONLY);
			assert.match(prompt, NOT_INSTRUCTIONS);
		});

		test("a new ticket session's and a ticket manager's prompts have ticket list and ticket show N: read only when needed, for reference, not the owner's instructions, own spec unchanged [FOX-109 AC10]", async () => {
			const c = await startCrew();
			for (const [who, prompt] of [
				["ticket session", c.lead.prompt],
				["manager", c.manager.prompt],
			] as const) {
				assert.match(prompt, new RegExp(`ticket ${ref(c.x)}\\b`), who);
				assert.match(prompt, /ticket list/, who);
				assert.match(prompt, /ticket show N\b/, who);
				assert.match(prompt, /only when[^.]{0,40}need/i, who);
				assert.match(prompt, REFERENCE_ONLY, who);
				assert.match(prompt, NOT_INSTRUCTIONS, who);
				assert.match(
					prompt,
					/(not|never)\b[^.]{0,60}(change|alter)[^.]{0,60}spec/i,
					who,
				);
			}
		});
	});
}
