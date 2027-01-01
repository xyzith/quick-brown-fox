/**
 * The real `claude` CLI: one round trip, a restart and a resumed turn, and a
 * real manager driving a real worker (split out of e2e.test.ts, FOX-67). Runs
 * only with FOX_E2E_CLAUDE=1.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
	generateSigningKey,
	type Repo,
	type SessionInfo,
	type SigningKey,
} from "@fox/shared";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import type { RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt } from "./fixtures/access.ts";
import { outerClaudeDir } from "./fixtures/claude-dir.ts";
import {
	connectDevice,
	restartTo,
	startHub,
	type TestHub,
} from "./fixtures/hub.ts";

/** The real claude, but `update` does nothing (FOX-223): a test must never update this machine's CLI. */
const CLAUDE = {
	bin: "bash",
	prefixArgs: [
		"-c",
		'[ "$1" = update ] || exec "$0" "$@"',
		process.env.CLAUDE_BIN || "claude",
	],
};

describe("real claude", {
	skip: process.env.FOX_E2E_CLAUDE !== "1",
}, () => {
	// Its own hub, and a device paired through devices.json; each test
	// starts its own runner on the real claude.
	const CN = "runner.access";
	const REPOS: Repo[] = [];
	const runnerLog: string[] = [];
	let server: TestHub["server"];
	let made: TestHub["made"];
	let base = "";
	let tmp = "";
	let paths: RunnerPaths;
	let runner: Runner | undefined;
	let deviceKey: SigningKey;
	let runnerPub = "";

	before(async () => {
		// The real claude needs the login in there.
		if (outerClaudeDir !== undefined)
			process.env.CLAUDE_CONFIG_DIR = outerClaudeDir;
		tmp = await mkdtemp(join(tmpdir(), "fox-e2e-claude-"));
		paths = { configDir: join(tmp, "config"), stateDir: join(tmp, "state") };
		deviceKey = await generateSigningKey();
		await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
		await writeFile(
			join(paths.configDir, "devices.json"),
			JSON.stringify([
				{
					kid: deviceKey.kid,
					pub: deviceKey.pub,
					name: "phone",
					pairedAt: "x",
				},
			]),
			{ mode: 0o600 },
		);
		runnerPub = (await loadOrCreateRunnerKey(paths.configDir)).pub;
		const runners = new RunnerStore(":memory:");
		runners.add(runnerPub, "NOVA", "nova");
		const hub = await startHub({
			tickets: new TicketStore(":memory:", undefined, REPOS),
			runners,
			repos: REPOS,
		});
		server = hub.server;
		made = hub.made;
		base = hub.base;
	});

	after(async () => {
		await runner?.stop();
		made.close();
		server.close();
		await rm(tmp, { recursive: true, force: true });
	});

	test("round trip, runner restart, resumed turn", {
		timeout: 300_000,
	}, async () => {
		const real = new Runner({
			paths: { configDir: paths.configDir, stateDir: join(tmp, "state-real") },
			hubUrl: `${base}/runner/ws`,
			hubHeaders: async () => ({
				"Cf-Access-Jwt-Assertion": await jwt({ common_name: CN }, "aud-runner"),
			}),
			repos: REPOS,
			claude: CLAUDE,
			log: (m) => runnerLog.push(m),
		});
		await real.start();
		runner = real;
		const d = await connectDevice(base, deviceKey, runnerPub);
		const isResult = (m: { type: string; body: unknown }) =>
			m.type === "session.event" &&
			(m.body as { event: { type: string } }).event.type === "result";
		try {
			const r1 = d.next(isResult, 120_000);
			const ack = await d.command("session.create", {
				cwd: tmp,
				prompt: "Reply with exactly the word: pong. No tools, nothing else.",
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const { sessionId } = ack.result as { sessionId: string };
			const e1 = (await r1).body as {
				event: { result: string; session_id: string };
			};
			assert.match(e1.event.result, /pong/i);
			assert.equal(e1.event.session_id, sessionId);
			const h = await d.request<
				{ events: { event: { subtype?: string; permissionMode?: string } }[] },
				"session.history"
			>("session.history", { sessionId, fromSeq: 0 });
			assert.equal(
				h.events.find((e) => e.event.subtype === "init")?.event.permissionMode,
				"bypassPermissions",
			);

			const r2 = d.next(isResult, 120_000);
			await d.command("session.send", {
				sessionId,
				text: "What word did you just reply with? Answer with that word only.",
			});
			const e2 = (await r2).body as { event: { result: string } };
			assert.match(e2.event.result, /pong/i);

			// Restart the runner: the third turn resumes and still remembers.
			const again = new Runner({
				paths: {
					configDir: paths.configDir,
					stateDir: join(tmp, "state-real"),
				},
				hubUrl: `${base}/runner/ws`,
				hubHeaders: async () => ({
					"Cf-Access-Jwt-Assertion": await jwt(
						{ common_name: CN },
						"aud-runner",
					),
				}),
				repos: REPOS,
				claude: CLAUDE,
				log: (m) => runnerLog.push(m),
			});
			runner = await restartTo(runner, again, d);
			const r3 = d.next(isResult, 120_000);
			const ack3 = await d.command("session.send", {
				sessionId,
				text: "Which word was it, once more? That word only.",
			});
			assert.equal(ack3.ok, true, ack3.error ?? "");
			const e3 = (await r3).body as {
				event: { result: string; session_id: string };
			};
			assert.match(e3.event.result, /pong/i);
			assert.equal(e3.event.session_id, sessionId, "resume keeps the id");

			// AskUserQuestion reaches the device and the answer reaches claude.
			const asked = d.next(
				(m) =>
					m.type === "session.event" &&
					(m.body.event as { type: string }).type === "control_request",
				120_000,
			);
			const r4 = d.next(isResult, 180_000);
			await d.command("session.send", {
				sessionId,
				text: "Use the AskUserQuestion tool to ask me one question: which fruit, options Apple and Kiwi. Then reply with only the fruit I picked.",
			});
			const q = (await asked).body as {
				event: {
					request_id: string;
					request: {
						tool_name: string;
						input: { questions: { question: string }[] };
					};
				};
			};
			assert.equal(q.event.request.tool_name, "AskUserQuestion");
			const ackQ = await d.command("session.answer", {
				sessionId,
				requestId: q.event.request_id,
				decision: "allow",
				answers: { [q.event.request.input.questions[0].question]: "Kiwi" },
			});
			assert.equal(ackQ.ok, true, ackQ.error ?? "");
			const e4 = (await r4).body as { event: { result: string } };
			assert.match(e4.event.result, /kiwi/i);
			console.log(
				`real claude: ${[e1, e2, e3, e4].map((e) => JSON.stringify((e as { event: { result: string } }).event.result)).join(" / ")}`,
			);
		} finally {
			d.close();
		}
	});

	test("a real manager drives a real worker through the CLI", {
		timeout: 600_000,
	}, async () => {
		const stateDir = join(tmp, "state-mgr");
		const real = new Runner({
			paths: { configDir: paths.configDir, stateDir },
			hubUrl: `${base}/runner/ws`,
			hubHeaders: async () => ({
				"Cf-Access-Jwt-Assertion": await jwt({ common_name: CN }, "aud-runner"),
			}),
			repos: REPOS,
			claude: CLAUDE,
			log: (m) => runnerLog.push(m),
		});
		const d = await connectDevice(base, deviceKey, runnerPub);
		try {
			runner = await restartTo(runner, real, d);
			const repo = join(tmp, "real-mgr-repo");
			await mkdir(repo);
			execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
			execFileSync("git", [
				"-C",
				repo,
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@example.invalid",
				"commit",
				"-q",
				"--allow-empty",
				"-m",
				"init",
			]);
			const ack = await d.command("session.create", {
				cwd: repo,
				manager: true,
				prompt:
					"Smoke test. Start exactly one worker with the prompt: Reply with exactly the word: kumquat. No tools. Wait for it, then close it, then reply with only the worker's result word.",
			});
			assert.equal(ack.ok, true, ack.error ?? "");
			const { sessionId } = ack.result as { sessionId: string };
			const done = await d.next(
				(m) =>
					m.type === "session.event" &&
					(m.body as { sessionId: string }).sessionId === sessionId &&
					(m.body as { event: { type: string } }).event.type === "result",
				540_000,
			);
			const result = (done.body as { event: { result: string } }).event.result;
			const { sessions } = await d.request<
				{ sessions: SessionInfo[] },
				"session.list"
			>("session.list", {});
			const workers = sessions.filter((s) => s.parent === sessionId);
			console.log(
				`real manager: ${JSON.stringify(result)}; workers ${JSON.stringify(workers.map((w) => w.worktree))}`,
			);
			assert.match(result, /kumquat/i);
			assert.equal(workers.length, 1);
			assert.equal(workers[0].worktree?.removed, true);
		} finally {
			d.close();
		}
	});
});
