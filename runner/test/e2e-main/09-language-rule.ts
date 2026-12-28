/**
 * Every session's system prompt carries the language rule (#50). A module of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { SessionHistory, SessionInfo } from "@fox/shared";
import { LANGUAGE_RULE } from "../../src/manager.ts";
import { controlSocket } from "../../src/paths.ts";
import { workerCall } from "../../src/worker-cli.ts";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { ticketPromptOf } from "../fixtures/phase-docs.ts";
import { gitRepo, waitFor } from "../fixtures/util.ts";

export function register(ctx: MainCtx) {
	const {
		approve,
		listed,
		quietNova,
		setAutoStart,
		startPlanner,
		systemPrompt,
		tickets,
	} = ctx;
	describe("every session's system prompt carries the language rule (#50)", () => {
		before(quietNova);
		type Init = { argv: string[]; foxEnv: Record<string, string> };
		let repo: string;
		const sock = () => controlSocket(ctx.paths);
		const eventsOf = async (sessionId: string) =>
			(
				await ctx.device.request<SessionHistory, "session.history">(
					"session.history",
					{ sessionId, fromSeq: 0 },
				)
			).events.map((e) => e.event as Partial<Init> & { type: string });
		/** Every claude process started for a session, oldest first. */
		const initsOf = async (sessionId: string) =>
			(await eventsOf(sessionId)).filter((e): e is Init & { type: string } =>
				Array.isArray(e.argv),
			);
		const nthInit = (sessionId: string, n = 1) =>
			waitFor(
				async () => (await initsOf(sessionId))[n - 1],
				`claude #${n} of ${sessionId}`,
			);
		const resultsOf = async (sessionId: string) =>
			(await eventsOf(sessionId)).filter((e) => e.type === "result").length;
		/** Until the runner says the session's turn is over (not busy, doneAt set). */
		const settled = (sessionId: string) =>
			waitFor(async () => {
				const { sessions } = await ctx.device.request<
					{ sessions: SessionInfo[] },
					"session.list"
				>("session.list", {});
				const s = sessions.find((x) => x.sessionId === sessionId);
				return s && !s.busy && s.doneAt;
			}, `${sessionId} done with its turn`);
		const create = async (body: Record<string, unknown>) => {
			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "hi",
				...body,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			return (ack.result as { sessionId: string }).sessionId;
		};
		/** The one --append-system-prompt text, with the language rule in it. */
		const promptWithRule = (argv: string[]) => {
			const flags = argv.filter((a) => a === "--append-system-prompt");
			assert.equal(flags.length, 1, "one --append-system-prompt");
			const prompt = systemPrompt(argv);
			assert.ok(prompt.startsWith(LANGUAGE_RULE), "the language rule first");
			return prompt;
		};
		const closeAll: string[] = [];
		const made: number[] = [];
		/** A ticket on the test repo, cancelled after the describe. */
		const newTicket = (title: string) => {
			const t = tickets.create(
				{
					title,
					repo,
					story: "身為擁有者，我希望 session 說中文。",
					acceptance: ["Given 一個 session，When 它回覆，Then 是中文"],
				},
				"user",
			);
			made.push(t.id);
			return t;
		};

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			await setAutoStart(false);
			repo = gitRepo(listed(join(ctx.tmp, "lang-repo")));
		});
		after(async () => {
			for (const sessionId of closeAll.reverse()) {
				await settled(sessionId).catch(() => {});
				await ctx.device.command("session.close", { sessionId });
			}
			// Every one, even if a test left one where it cannot be cancelled.
			for (const id of made)
				if (!["cancelled", "done"].includes(tickets.get(id)?.status ?? ""))
					try {
						tickets.setStatusByUser(id, "cancelled");
					} catch {}
		});

		test("a plain session is told to talk to the owner in the language of their global instructions (else the user's), naming none itself; code, commands, commit messages, repo files and thinking as before [FOX-50 AC1]", async () => {
			const id = await create({});
			closeAll.push(id);
			const prompt = promptWithRule((await nthInit(id)).argv);
			// FOX-169: the repo names no language for the owner.
			assert.doesNotMatch(LANGUAGE_RULE, /Chinese|中文/);
			assert.match(
				prompt,
				/talk to the owner in the language their own global instructions \(their user CLAUDE\.md\) name; if they name none, reply in the language the user writes in/,
			);
			assert.match(prompt, /AskUserQuestion questions and options/);
			assert.match(
				prompt,
				/Code, commands, flags, identifiers, commit messages and repo files \(such as AGENTS\.md\) keep the language they use now/,
			);
			assert.match(prompt, /Think in whatever language you like/);
		});

		test("a planner gets the language rule next to its planner rules [FOX-50 AC2]", async () => {
			const p = await startPlanner(repo);
			closeAll.push(p.sessionId);
			const prompt = promptWithRule(p.argv);
			assert.match(prompt, /Quick Brown Fox planner session/);
			assert.match(prompt, /ticket draft create/);
		});

		test("a manager and a ticket session get the language rule next to their own rules [FOX-50 AC3]", async () => {
			const mgr = await create({ manager: true });
			closeAll.push(mgr);
			const m = promptWithRule((await nthInit(mgr)).argv);
			assert.match(m, /Quick Brown Fox manager session/);
			assert.match(m, /worker create/);

			const t = newTicket("語言規則");
			await approve(t.id);
			const lead = await create({ ticket: t.id });
			closeAll.push(lead);
			// The ticket's own rules, after the language rule (which names the
			// spec's language too).
			const leadArgv = (await nthInit(lead)).argv;
			promptWithRule(leadArgv);
			// FOX-116: the rules are in the skeleton and its phase documents.
			const l = ticketPromptOf(leadArgv).slice(LANGUAGE_RULE.length);
			assert.match(l, /You own this ticket from start to finish/);
			assert.match(
				l,
				/Write ticket progress notes, decisions and blockers in the language of the ticket spec/,
			);
		});

		test("a manager's worker, and a worker of a manager on a ticket, get the language rule next to the worker rules [FOX-50 AC4]", async () => {
			const mgr = await create({ manager: true });
			closeAll.push(mgr);
			const token = (await nthInit(mgr)).foxEnv.FOX_SESSION_TOKEN;
			const w = (await workerCall(sock(), token, "create", {
				prompt: "part",
			})) as { sessionId: string };
			closeAll.push(w.sessionId);
			promptWithRule((await nthInit(w.sessionId)).argv);

			// A manager on a ticket, as older manager runs left them: its
			// workers get the ticket's worker rules.
			const t = newTicket("worker 語言");
			// The runner writes meta.json at the end of a turn: patch it after,
			// until the ticket is still there on the next read.
			await settled(mgr);
			const metaPath = join(ctx.paths.stateDir, "sessions", mgr, "meta.json");
			await waitFor(async () => {
				const meta = JSON.parse(await readFile(metaPath, "utf8"));
				if (meta.ticket === t.id) return true;
				await writeFile(
					`${metaPath}.tmp`,
					JSON.stringify({ ...meta, ticket: t.id }),
				);
				await rename(`${metaPath}.tmp`, metaPath);
			}, "the manager's meta names the ticket");
			const tw = (await workerCall(sock(), token, "create", {
				prompt: "ticket part",
			})) as { sessionId: string };
			closeAll.push(tw.sessionId);
			const p = promptWithRule((await nthInit(tw.sessionId)).argv);
			assert.match(p, /You are a Quick Brown Fox worker session/);
			assert.match(p, new RegExp(`ticket FOX-${t.id}`));
		});

		test("a resumed session still gets the language rule, its own rules too [FOX-50 AC5]", async () => {
			for (const kind of [{}, { manager: true }]) {
				const id = await create(kind);
				closeAll.push(id);
				const first = await nthInit(id);
				await settled(id);
				const closed = await ctx.device.command("session.close", {
					sessionId: id,
				});
				assert.equal(closed.ok, true, closed.error ?? "");
				const sent = await ctx.device.command("session.send", {
					sessionId: id,
					text: "again",
				});
				assert.equal(sent.ok, true, sent.error ?? "");
				const again = await nthInit(id, 2);
				assert.ok(again.argv.includes("--resume"), "a resume");
				const prompt = promptWithRule(again.argv);
				assert.equal(prompt, systemPrompt(first.argv));
				await waitFor(async () => (await resultsOf(id)) === 2, "second turn");
			}
		});
	});
}
