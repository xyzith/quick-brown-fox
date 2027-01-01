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

export function register(ctx: MainCtx) {
	const { listed, quietNova, startPlanner, tickets } = ctx;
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
				severity: "later",
				effect: "nothing",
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
					lead: { sid: string; env: Env };
					manager: { sid: string; env: Env };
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
					},
					manager: {
						sid: mgr,
						env: mgrEnv,
					},
					worker: { sid: w.sessionId, env: wInit.foxEnv },
				};
			})();
			return crew;
		};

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
			await ok([
				...["followup", "--title", "Lookup F", "--note", "N"],
				...["--severity", "later", "--effect", "e"],
			]);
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
					"--severity",
					"later",
					"--effect",
					"e",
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
				[
					...["followup", "--title", "T", "--note", "N"],
					...["--severity", "later", "--effect", "e"],
				],
				["blocker", "--where", "W", "--need", "N"],
				["manual", "--title", "T", "--note", "N"],
			]) {
				const r = await cli(planner.env, args);
				assert.notEqual(r.code, 0, args.join(" "));
				// FOX-319: manual is refused for the missing ticket number.
				const why =
					args[0] === "manual"
						? /name the ticket the manual step is for/
						: /ticket draft create\|update/;
				assert.match(r.stderr, why, args.join(" "));
			}
			const after = tickets.get(id.a) as Ticket;
			assert.equal(tickets.events(id.a).length, eventsBefore);
			assert.deepEqual(after, before);
		});
	});
}
