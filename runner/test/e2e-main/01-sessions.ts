/**
 * Sessions over the signed protocol: create, list, history, worktrees, a manager's workers, replays and forgeries, an unapproved runner key, a restart, a question. A module of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
	generateSigningKey,
	type SessionClosed,
	type SessionInfo,
	type SessionInspect,
	signEnvelope,
	signRunnerAuth,
} from "@fox/shared";
import WebSocket from "ws";
import { controlSocket } from "../../src/paths.ts";
import type { WorkerOp } from "../../src/runner/control.ts";
import { Runner } from "../../src/runner.ts";
import { workerCall } from "../../src/worker-cli.ts";
import { jwt, ownerHeaders } from "../fixtures/access.ts";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { sessionInit } from "../fixtures/hub.ts";
import { waitFor } from "../fixtures/util.ts";

export function register(ctx: MainCtx) {
	const { CN, FAKE, NO_SESSION, REPOS, restartTo, runnerLog } = ctx;
	test("signed session.create → claude output → session.send → reply", async () => {
		const rejectedBefore = ctx.device.rejected;
		const created = ctx.device.next((m) => m.type === "session.created");
		const firstResult = ctx.device.next(
			(m) =>
				m.type === "session.event" &&
				(m.body.event as { type: string }).type === "result",
		);
		const ack = await ctx.device.command("session.create", {
			cwd: ctx.tmp,
			prompt: "hello",
		});
		assert.equal(ack.ok, true, ack.error ?? "");
		const { sessionId } = ack.result as { sessionId: string };
		assert.equal(
			((await created).body as { sessionId: string }).sessionId,
			sessionId,
		);
		const r1 = (await firstResult).body as {
			sessionId: string;
			seq: number;
			event: { result: string };
		};
		assert.equal(r1.sessionId, sessionId);
		assert.equal(r1.event.result, "echo: hello");

		const second = ctx.device.next(
			(m) =>
				m.type === "session.event" &&
				(m.body.event as { type: string }).type === "result",
		);
		assert.equal(
			(await ctx.device.command("session.send", { sessionId, text: "again" }))
				.ok,
			true,
		);
		const r2 = (await second).body as {
			seq: number;
			event: { result: string; num_turns: number };
		};
		assert.equal(r2.event.result, "echo: again");
		assert.equal(r2.event.num_turns, 2);
		assert.ok(r2.seq > r1.seq);

		const out = await readFile(
			join(ctx.paths.stateDir, "sessions", sessionId, "out.jsonl"),
			"utf8",
		);
		assert.match(out, /echo: again/);
		assert.equal(ctx.device.rejected, rejectedBefore);
	});

	test("session.list and session.history (signed reads)", async () => {
		const { sessions } = await ctx.device.request<
			{ sessions: { sessionId: string; title: string; running: boolean }[] },
			"session.list"
		>("session.list", {});
		assert.equal(sessions.length, 1);
		assert.equal(sessions[0].title, "hello");
		assert.equal(sessions[0].running, true);
		const h = await ctx.device.request<
			{ events: { seq: number; event: { type: string } }[]; more: boolean },
			"session.history"
		>("session.history", { sessionId: sessions[0].sessionId, fromSeq: 0 });
		assert.deepEqual(
			h.events.map((e) => e.event.type),
			[
				"system",
				"user",
				"assistant",
				"result",
				"system",
				"user",
				"assistant",
				"result",
			],
		);
		assert.equal(h.more, false);
	});

	test("history of an unknown session is an error ack", async () => {
		const ack = await ctx.device.command("session.history", {
			sessionId: NO_SESSION,
			fromSeq: 0,
		});
		assert.equal(ack.ok, false);
		assert.match(ack.error ?? "", /no such session/);
	});

	test("session.create in a missing dir is an error ack", async () => {
		const ack = await ctx.device.command("session.create", {
			cwd: join(ctx.tmp, "nope"),
			prompt: "hi",
		});
		assert.equal(ack.ok, false);
		assert.match(ack.error ?? "", /not a directory/);
	});

	test("signed session.create in a worktree, then session.close removes it", async () => {
		const repo = join(ctx.tmp, "e2e-repo");
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
		await mkdir(repo);
		git("init", "-q", "-b", "main");
		git(
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.invalid",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			"init",
		);
		const result = ctx.device.next(
			(m) =>
				m.type === "session.event" &&
				(m.body.event as { type: string }).type === "result",
		);
		const ack = await ctx.device.command("session.create", {
			cwd: repo,
			prompt: "wt",
			worktree: { base: "main" },
		});
		assert.equal(ack.ok, true, ack.error ?? "");
		const { sessionId } = ack.result as { sessionId: string };
		await result;
		const { sessions } = await ctx.device.request<
			{ sessions: SessionInfo[] },
			"session.list"
		>("session.list", {});
		const info = sessions.find((s) => s.sessionId === sessionId);
		assert.equal(info?.worktree?.branch, `fox/${sessionId.slice(0, 8)}`);
		assert.equal(info?.cwd, info?.worktree?.path);

		const exit = ctx.device.next((m) => m.type === "session.exit");
		const closed = await ctx.device.request<SessionClosed, "session.close">(
			"session.close",
			{ sessionId },
		);
		assert.deepEqual(closed, { sessionId, worktree: { removed: true } });
		await exit;
		assert.equal(git("branch", "--list", "fox/*"), "");
	});

	test("a manager drives workers through the CLI, scoped by its token", async () => {
		const repo = join(ctx.tmp, "mgr-repo");
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
		await mkdir(repo);
		git("init", "-q", "-b", "main");
		git(
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.invalid",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			"init",
		);
		const startManager = async () => {
			const ack = await ctx.device.command("session.create", {
				cwd: repo,
				prompt: "plan",
				manager: true,
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const { sessionId } = ack.result as { sessionId: string };
			const init = await sessionInit(ctx.device, sessionId);
			return { sessionId, env: init.foxEnv };
		};
		const mgr = await startManager();
		const sock = controlSocket(ctx.paths);
		const call = (
			op: WorkerOp,
			args: Record<string, unknown>,
			token = mgr.env.FOX_SESSION_TOKEN,
		) => workerCall(sock, token, op, args);

		// The real CLI, as the manager's Bash would run it.
		// Async: the runner lives in this process and must keep answering.
		const out = await new Promise<string>((resolve, reject) => {
			const cli = spawn(mgr.env.FOX_RUNNER_BIN, ["worker", "create", "-"], {
				env: { ...process.env, ...mgr.env },
			});
			let o = "";
			let e = "";
			cli.stdout.on("data", (c) => {
				o += c;
			});
			cli.stderr.on("data", (c) => {
				e += c;
			});
			cli.on("error", reject);
			cli.on("close", (code) =>
				code === 0 ? resolve(o) : reject(new Error(`cli ${code}: ${e}`)),
			);
			cli.stdin.end("do the thing");
		});
		const created = JSON.parse(out) as {
			sessionId: string;
			branch: string;
			path: string;
		};
		assert.equal(created.branch, `fox/${created.sessionId.slice(0, 8)}`);
		assert.equal(
			created.path,
			join(ctx.paths.stateDir, "worktrees", created.sessionId),
		);
		const w = created.sessionId;

		const waited = (await call("wait", { id: w, timeout: 10 })) as {
			state: string;
			result: string;
		};
		assert.deepEqual(
			{ state: waited.state, result: waited.result },
			{ state: "idle", result: "echo: do the thing" },
		);
		await call("send", { id: w, text: "more" });
		assert.equal(
			((await call("wait", { id: w })) as { result: string }).result,
			"echo: more",
		);
		const { workers } = (await call("list", {})) as {
			workers: { sessionId: string; state: string }[];
		};
		assert.deepEqual(
			workers.map((x) => [x.sessionId, x.state]),
			[[w, "idle"]],
		);
		const { sessions } = await ctx.device.request<
			{ sessions: SessionInfo[] },
			"session.list"
		>("session.list", {});
		assert.equal(
			sessions.find((s) => s.sessionId === w)?.parent,
			mgr.sessionId,
		);
		assert.equal(
			sessions.find((s) => s.sessionId === mgr.sessionId)?.manager,
			true,
		);

		const inspected = await ctx.device.request<
			SessionInspect,
			"session.inspect"
		>("session.inspect", { sessionId: mgr.sessionId });
		assert.deepEqual(
			inspected.items.map((i) => [i.sessionId, i.state, i.worktree?.ahead]),
			[
				[w, "idle", 0],
				[mgr.sessionId, "idle", undefined],
			],
		);

		// Tokens: a wrong one, and another manager's workers.
		await assert.rejects(call("list", {}, "forged"), /unknown or expired/);
		await assert.rejects(call("list", {}, ""), /FOX_SESSION_TOKEN/);
		const other = await startManager();
		await assert.rejects(
			call("read", { id: w }, other.env.FOX_SESSION_TOKEN),
			/not your worker/,
		);
		assert.deepEqual(await call("list", {}, other.env.FOX_SESSION_TOKEN), {
			workers: [],
		});

		// At most four running workers per manager.
		const more: string[] = [];
		for (let i = 0; i < 3; i++)
			more.push(
				((await call("create", { prompt: `w${i}` })) as { sessionId: string })
					.sessionId,
			);
		await assert.rejects(call("create", { prompt: "w4" }), /max 4/);

		for (const id of [w, ...more]) {
			await call("wait", { id });
			assert.deepEqual(await call("close", { id }), {
				sessionId: id,
				worktree: { removed: true },
			});
		}
		assert.equal(git("branch", "--list", "fox/*"), "");
	});

	test("send to an unknown session is an error ack", async () => {
		const ack = await ctx.device.command("session.send", {
			sessionId: NO_SESSION,
			text: "hi",
		});
		assert.equal(ack.ok, false);
		assert.match(ack.error ?? "", /no such session/);
	});

	test("a replayed command is refused", async () => {
		const env = await signEnvelope(ctx.device.key, "session.send", {
			sessionId: NO_SESSION,
			text: "x",
		});
		const raw = new WebSocket(`${ctx.base}/admin/ws`, {
			headers: await ownerHeaders(),
		});
		await new Promise((r) => raw.once("open", r));
		const acks: { ok: boolean; error?: string }[] = [];
		raw.on("message", (d) => {
			const f = JSON.parse(d.toString());
			if (f.t === "evt" && f.env.type === "ack") acks.push(f.env.body);
		});
		raw.send(JSON.stringify({ t: "cmd", env }));
		raw.send(JSON.stringify({ t: "cmd", env }));
		await waitFor(() => acks.length >= 2, "both acks");
		raw.close();
		// Either may be acked first: the original waits on a disk read.
		assert.deepEqual(acks.map((a) => a.error === "replay").sort(), [
			false,
			true,
		]);
		assert.match(
			acks.find((a) => a.error !== "replay")?.error ?? "",
			/no such session/,
		);
	});

	test("a tampered command is refused", async () => {
		const env = await signEnvelope(ctx.device.key, "session.create", {
			cwd: ctx.tmp,
			prompt: "a",
		});
		const raw = new WebSocket(`${ctx.base}/admin/ws`, {
			headers: await ownerHeaders(),
		});
		await new Promise((r) => raw.once("open", r));
		const ack = new Promise<{ error?: string }>((resolve) =>
			raw.on("message", (d) => {
				const f = JSON.parse(d.toString());
				if (f.t === "evt" && f.env.type === "ack") resolve(f.env.body);
			}),
		);
		raw.send(
			JSON.stringify({
				t: "cmd",
				env: { ...env, body: { cwd: "/", prompt: "a" } },
			}),
		);
		assert.equal((await ack).error, "bad-signature");
		raw.close();
	});

	test("events from an unapproved runner key never reach the device; the real runner stays", async () => {
		const before = ctx.device.rejected;
		let events = 0;
		const off = ctx.device.on(() => events++);
		const fake = await generateSigningKey();
		const impostor = new WebSocket(`${ctx.base}/runner/ws`, {
			headers: {
				"Cf-Access-Jwt-Assertion": await jwt({ common_name: CN }, "aud-runner"),
			},
		});
		const frames: { t: string; nonce?: string; state?: string }[] = [];
		impostor.on("message", (d) => frames.push(JSON.parse(String(d))));
		await new Promise((r) => impostor.once("open", r));
		impostor.send(
			JSON.stringify({ t: "hello", runnerPub: fake.pub, protocol: 1 }),
		);
		const ch = await waitFor(
			() => frames.find((f) => f.t === "challenge"),
			"challenge",
		);
		impostor.send(
			JSON.stringify({
				t: "auth",
				sig: await signRunnerAuth(fake, ch.nonce as string),
			}),
		);
		await waitFor(
			() => frames.some((f) => f.t === "auth.state" && f.state === "pending"),
			"impostor pending",
		);
		const env = await signEnvelope(fake, "session.event", {
			sessionId: NO_SESSION,
			seq: 0,
			event: {},
		});
		impostor.send(JSON.stringify({ t: "send", env }));
		await new Promise((r) => setTimeout(r, 200));
		impostor.close();
		off();
		assert.equal(ctx.device.rejected, before);
		assert.equal(events, 0);
		assert.equal(ctx.device.isOnline("nova"), true);
	});

	test("after a runner restart, send resumes the session", async () => {
		await waitFor(
			() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
			"runner and device online",
			15_000,
		);
		const { sessions } = await ctx.device.request<
			{ sessions: { sessionId: string; running: boolean }[] },
			"session.list"
		>("session.list", {});
		const sessionId = sessions[sessions.length - 1].sessionId;
		const restarted = new Runner({
			paths: ctx.paths,
			hubUrl: `${ctx.base}/runner/ws`,
			hubHeaders: async () => ({
				"Cf-Access-Jwt-Assertion": await jwt({ common_name: CN }, "aud-runner"),
			}),
			repos: REPOS,
			claude: { bin: process.execPath, prefixArgs: [FAKE] },
			log: (m) => runnerLog.push(m),
			replacedDelayMs: 100,
		});
		await restartTo(restarted, ctx.device);

		const before = await ctx.device.request<
			{ sessions: { sessionId: string; running: boolean }[] },
			"session.list"
		>("session.list", {});
		assert.equal(
			before.sessions.find((s) => s.sessionId === sessionId)?.running,
			false,
		);
		const reply = ctx.device.next(
			(m) =>
				m.type === "session.event" &&
				(m.body.event as { type: string }).type === "result",
		);
		const ack = await ctx.device.command("session.send", {
			sessionId,
			text: "back again",
		});
		assert.equal(ack.ok, true, ack.error ?? "");
		const r = (await reply).body as {
			sessionId: string;
			seq: number;
			event: { result: string };
		};
		assert.equal(r.sessionId, sessionId);
		assert.equal(r.event.result, "echo: back again");
		assert.ok(runnerLog.some((l) => l.startsWith(`resume ${sessionId}`)));
		// Live seq and history agree after the resume.
		const h = await ctx.device.request<
			{ events: { seq: number }[] },
			"session.history"
		>("session.history", { sessionId, fromSeq: r.seq });
		assert.equal(h.events[0]?.seq, r.seq);
	});

	test("a question from claude is answered with a signed session.answer", async () => {
		type Ctl = {
			type: string;
			request_id: string;
			request: { tool_name: string };
		};
		const asked = ctx.device.next(
			(m) =>
				m.type === "session.event" &&
				(m.body.event as { type: string }).type === "control_request",
		);
		const done = ctx.device.next(
			(m) =>
				m.type === "session.event" &&
				(m.body.event as { type: string }).type === "result",
		);
		const { sessionId } = await ctx.device.request<
			{ sessionId: string },
			"session.create"
		>("session.create", { cwd: ctx.tmp, prompt: "ASK" });
		const ev = (await asked).body as { sessionId: string; event: Ctl };
		assert.equal(ev.sessionId, sessionId);
		assert.equal(ev.event.request.tool_name, "AskUserQuestion");

		const { sessions } = await ctx.device.request<
			{ sessions: { sessionId: string; waiting: boolean }[] },
			"session.list"
		>("session.list", {});
		assert.equal(
			sessions.find((s) => s.sessionId === sessionId)?.waiting,
			true,
		);
		const blocked = await ctx.device.command("session.send", {
			sessionId,
			text: "?",
		});
		assert.match(blocked.error ?? "", /waiting for an answer/);

		const ack = await ctx.device.command("session.answer", {
			sessionId,
			requestId: ev.event.request_id,
			decision: "allow",
			answers: { "Which color?": "Red" },
		});
		assert.equal(ack.ok, true, ack.error ?? "");
		const r = (await done).body as { event: { result: string } };
		assert.equal(r.event.result, "Red");
	});

	test("the unapproved impostor never replaced the runner", async () => {
		await waitFor(() => ctx.runner.hubConnected, "runner connected", 15_000);
		assert.equal(ctx.runner.hubState, "paired");
		assert.ok(!runnerLog.some((l) => l.includes("closed 4000")));
	});
}
