/**
 * A hub that sends what it should not: a fake hub on loopback against a real
 * runner (split out of e2e.test.ts, FOX-67).
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type SigningKey,
	signAuthorization,
	signEnvelope,
	type Ticket,
} from "@fox/shared";
import type WebSocket from "ws";
import { LEGACY_AGENT, writeAgents } from "../src/agents.ts";
import type { RunnerPaths } from "../src/paths.ts";
import { RESUME_TEXT } from "../src/quota.ts";
import { Runner } from "../src/runner.ts";
import { namedRepos } from "./fixtures/repos.ts";
import { gitRepo, homeIn, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
/** The runner's repo list: two temp checkouts, as the shared e2e hub has. */
const named = namedRepos();
const REPOS = named.repos;
for (const r of REPOS) gitRepo(r.path, { README: "x\n" });

describe("a hub that sends what it should not (fake hub, real runner)", () => {
	let wss: import("ws").WebSocketServer;
	let hub: WebSocket;
	let r: Runner;
	let fhPaths: RunnerPaths;
	let key: SigningKey;
	let dir: string;
	const got: Record<string, unknown>[] = [];
	const log: string[] = [];
	let fakeTicket: Ticket | undefined;
	const raw = (f: unknown) => hub.send(JSON.stringify(f));
	type Env = { id: string; type: string; body: Record<string, unknown> };
	const ackOf = (id: string) =>
		waitFor(
			() =>
				got
					.map((f) => f.env as Env | undefined)
					.find((e) => e?.type === "ack" && e.body.re === id)?.body,
			`ack ${id}`,
		);
	const cmd = async (env: unknown) => {
		const { id } = env as { id: string };
		// Forget earlier acks for this id (a tampered copy of the same envelope).
		for (let i = got.length - 1; i >= 0; i--)
			if ((got[i].env as Env | undefined)?.body?.re === id) got.splice(i, 1);
		raw({ t: "cmd", conn: "c1", env });
		return ackOf(id);
	};
	/** The session's out.jsonl events. */
	const events = async (sessionId: string) =>
		(
			await readFile(
				join(fhPaths.stateDir, "sessions", sessionId, "out.jsonl"),
				"utf8",
			)
		)
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as { type?: string; subtype?: string });
	/** Lines of `type` in the session's out.jsonl (claude replays each user message). */
	const lines = async (sessionId: string, type: string) =>
		(await events(sessionId)).filter((e) => e.type === type).length;
	const userLines = (sessionId: string) => lines(sessionId, "user");
	const turnsDone = (sessionId: string, n: number) =>
		waitFor(
			async () => (await lines(sessionId, "result")) === n,
			`${n} turns done`,
		);

	before(async () => {
		const { WebSocketServer } = await import("ws");
		wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		await new Promise((res) => wss.once("listening", res));
		const connected = new Promise<WebSocket>((res) =>
			wss.on("connection", (ws) => {
				ws.on("message", (d) => {
					const f = JSON.parse(String(d));
					got.push(f);
					// Skips the challenge: this hub takes any key as paired NOVA.
					if (f.t === "hello")
						ws.send(
							JSON.stringify({
								t: "auth.state",
								state: "paired",
								role: "nova",
							}),
						);
					// Plays the hub's ticket store for one ticket, held honestly.
					if (f.t === "ticket" && fakeTicket)
						ws.send(
							JSON.stringify({
								t: "ticket.result",
								rid: f.rid,
								ok: true,
								result:
									f.op === "show"
										? { ticket: fakeTicket, events: [] }
										: fakeTicket,
							}),
						);
				});
				res(ws as unknown as WebSocket);
			}),
		);
		dir = await mkdtemp(join(tmpdir(), "fox-fakehub-"));
		fhPaths = { configDir: join(dir, "config"), stateDir: join(dir, "state") };
		key = await generateSigningKey();
		await mkdir(fhPaths.configDir, { recursive: true, mode: 0o700 });
		// A runner from before FOX-177: its one claude agent.
		await writeAgents(fhPaths.stateDir, [{ id: LEGACY_AGENT, kind: "claude" }]);
		await writeFile(
			join(fhPaths.configDir, "devices.json"),
			JSON.stringify([
				{ kid: key.kid, pub: key.pub, name: "phone", pairedAt: "x" },
			]),
			{ mode: 0o600 },
		);
		r = new Runner({
			home: homeIn(dir),
			paths: fhPaths,
			hubUrl: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
			hubHeaders: () => ({}),
			repos: REPOS,
			claude: { bin: process.execPath, prefixArgs: [FAKE] },
			log: (m) => log.push(m),
			// Resumes are sent on the next look (FOX-81): look often.
			quotaRerunMs: 200,
		});
		await r.start();
		hub = await connected;
		await waitFor(() => got.some((f) => f.t === "status"), "runner status");
	});
	after(async () => {
		await r.stop();
		wss.close();
		await rm(dir, { recursive: true, force: true });
		named.remove();
	});

	test("an unsigned, forged or edited session.interrupt, or a bare hub frame, does not stop the turn; a signed one does [FOX-13 AC3]", async () => {
		const resultsOf = async (sessionId: string) =>
			(await events(sessionId))
				.filter((e) => e.type === "result")
				.map((e) => e.subtype);
		const created = await cmd(
			await signEnvelope(key, "session.create", {
				cwd: dir,
				prompt: "SLEEP 1500",
			}),
		);
		assert.equal(created.ok, true, String(created.error));
		const sessionId = (created.result as { sessionId: string }).sessionId;
		await waitFor(async () => (await userLines(sessionId)) === 1, "turn runs");
		const stranger = await generateSigningKey();
		raw({ t: "interrupt", sessionId });
		raw({ t: "session.interrupt", sessionId });
		raw({ t: "cmd", conn: "c1", sessionId, type: "session.interrupt" });
		const unsigned = {
			v: 1,
			id: crypto.randomUUID(),
			ts: Date.now(),
			from: key.kid,
			type: "session.interrupt",
			body: { sessionId },
			sig: "AAAA",
		};
		assert.equal((await cmd(unsigned)).error, "bad-signature");
		const forged = await signEnvelope(stranger, "session.interrupt", {
			sessionId,
		});
		assert.equal((await cmd(forged)).error, "unknown-key");
		const other = await signEnvelope(key, "session.interrupt", {
			sessionId: crypto.randomUUID(),
		});
		const edited = { ...other, body: { sessionId } };
		assert.equal((await cmd(edited)).error, "bad-signature");
		await turnsDone(sessionId, 1);
		assert.deepEqual(await resultsOf(sessionId), ["success"], "ran to its end");

		await cmd(
			await signEnvelope(key, "session.send", {
				sessionId,
				text: "SLEEP 30000",
			}),
		);
		await waitFor(
			async () => (await userLines(sessionId)) === 2,
			"turn 2 runs",
		);
		const real = await cmd(
			await signEnvelope(key, "session.interrupt", { sessionId }),
		);
		assert.equal(real.ok, true, String(real.error));
		await turnsDone(sessionId, 2);
		assert.deepEqual(await resultsOf(sessionId), [
			"success",
			"error_during_execution",
		]);
		await cmd(await signEnvelope(key, "session.close", { sessionId }));
	});

	test("unsigned send / resume / continue frames and forged or replayed session.send write nothing to claude; a signed send still does [FOX-4 AC12]", async () => {
		const created = await cmd(
			await signEnvelope(key, "session.create", {
				cwd: dir,
				prompt: "hi",
				manager: true,
			}),
		);
		assert.equal(created.ok, true, String(created.error));
		const sessionId = (created.result as { sessionId: string }).sessionId;
		await turnsDone(sessionId, 1);
		const stranger = await generateSigningKey();
		for (const f of [
			{ t: "send", sessionId, text: "continue" },
			{ t: "resume", sessionId },
			{ t: "continue", sessionId, text: "繼續" },
			{ t: "session.send", sessionId, text: "continue" },
			{ t: "cmd", conn: "c1", sessionId, text: "continue" },
		])
			raw(f);
		const unsigned = {
			v: 1,
			id: crypto.randomUUID(),
			ts: Date.now(),
			from: key.kid,
			type: "session.send",
			body: { sessionId, text: "continue" },
			sig: "AAAA",
		};
		assert.equal((await cmd(unsigned)).error, "bad-signature");
		const forged = await signEnvelope(stranger, "session.send", {
			sessionId,
			text: "continue",
		});
		assert.equal((await cmd(forged)).error, "unknown-key");
		const real = await signEnvelope(key, "session.send", {
			sessionId,
			text: "from the owner",
		});
		const edited = { ...real, body: { sessionId, text: "continue" } };
		assert.equal((await cmd(edited)).error, "bad-signature");
		await sleep(300);
		assert.equal(await userLines(sessionId), 1, "nothing reached claude");

		assert.equal((await cmd(real)).ok, true);
		await waitFor(
			async () => (await userLines(sessionId)) === 2,
			"owner's send",
		);
		got.length = 0;
		raw({ t: "cmd", conn: "c1", env: real });
		assert.equal((await ackOf(real.id)).error, "replay");
		await sleep(200);
		assert.equal(await userLines(sessionId), 2);
		await waitFor(
			async () =>
				(await cmd(await signEnvelope(key, "session.close", { sessionId }))).ok,
			"close",
		);
	});

	test("rate-limit resume is the runner's alone: only the interrupted ticket session started with an authorization gets the fixed text, at resetsAt; hub frames change nothing [FOX-4 AC12]", async () => {
		const userTexts = async (sessionId: string) =>
			(
				await readFile(
					join(fhPaths.stateDir, "sessions", sessionId, "out.jsonl"),
					"utf8",
				)
			)
				.split("\n")
				.filter((l) => l)
				.map((l) => JSON.parse(l))
				.filter((e) => e.type === "user")
				.map((e) =>
					(e.message.content as { text?: string }[])
						.map((c) => c.text ?? "")
						.join(""),
				);
		const create = async (body: Record<string, unknown>) => {
			const a = await cmd(
				await signEnvelope(key, "session.create", {
					cwd: dir,
					manager: true,
					...body,
				} as never),
			);
			assert.equal(a.ok, true, String(a.error));
			return (a.result as { sessionId: string }).sessionId;
		};
		// Ticket sessions run in a worktree: their repo is a real one.
		const repoDir = gitRepo(join(dir, "repo"));
		const now = new Date().toISOString();
		const t: Ticket = {
			id: 1,
			title: "續行",
			repo: repoDir,
			story: "s",
			acceptance: [{ id: "AC1", text: "a", e2e: "pending" }],
			status: "ready",
			weight: "light",
			priority: "medium",
			decisions: [],
			followups: [],
			manualSteps: [],
			tests: {},
			sessions: [],
			createdAt: now,
			updatedAt: now,
		};
		t.authorization = await signAuthorization(key, t);
		fakeTicket = t;
		// Interrupted, with an authorization.
		const authorized = await create({
			prompt: "REJECT 2",
			ticket: 1,
			cwd: repoDir,
		});
		// Interrupted, but a plain manager (no ticket, no authorization).
		const plain = await create({ prompt: "REJECT 2" });
		// Authorized, not interrupted.
		fakeTicket = {
			...t,
			id: 2,
			authorization: await signAuthorization(key, { ...t, id: 2 }),
		};
		const calm = await create({ prompt: "hello", ticket: 2, cwd: repoDir });
		await waitFor(
			() =>
				r.quota.resumes.some((x) => x.sessionId === authorized) &&
				log.some((l) => l.startsWith(`session ${plain}: turn cut off`)),
			"both interruptions seen",
		);
		assert.deepEqual(
			r.quota.resumes.map((x) => x.sessionId),
			[authorized],
		);
		const at = r.quota.resumes[0].at;
		// The hub tries to get in first.
		for (const id of [authorized, plain, calm])
			for (const f of [
				{ t: "send", sessionId: id, text: "continue" },
				{ t: "resume", sessionId: id },
				{ t: "continue", sessionId: id, text: "hub text" },
				{ t: "session.send", sessionId: id, text: "hub text" },
				{
					t: "cmd",
					conn: "c1",
					env: {
						v: 1,
						id: crypto.randomUUID(),
						ts: Date.now(),
						from: key.kid,
						type: "session.send",
						body: { sessionId: id, text: "hub text" },
						sig: "AAAA",
					},
				},
			])
				raw(f);
		await sleep(Math.max(0, at - Date.now() - 300));
		for (const id of [authorized, plain, calm])
			assert.equal((await userTexts(id)).length, 1, `${id} before the reset`);
		const texts = await waitFor(async () => {
			const x = await userTexts(authorized);
			return x.length === 2 && x;
		}, "the resume");
		assert.equal(texts[1], RESUME_TEXT);
		await sleep(500);
		assert.equal((await userTexts(authorized)).length, 2);
		assert.equal((await userTexts(plain)).length, 1, "plain manager untouched");
		assert.equal((await userTexts(calm)).length, 1, "calm manager untouched");
		assert.ok(
			got.some(
				(f) =>
					f.t === "ticket" &&
					f.op === "progress" &&
					f.session === authorized &&
					/^runner: quota reset at/.test(
						String((f.args as { text: string }).text),
					),
			),
		);
		fakeTicket = undefined;
	});

	test("auto-start toggles the hub sends without a valid device signature are refused; a hub start while paused does nothing [FOX-4 AC13]", async () => {
		assert.equal(r.autoStart, true);
		raw({ t: "autostart", on: false });
		raw({ t: "status", autoStart: false });
		const stranger = await generateSigningKey();
		assert.equal(
			(
				await cmd(
					await signEnvelope(stranger, "runner.autostart", { on: false }),
				)
			).error,
			"unknown-key",
		);
		const signedOn = await signEnvelope(key, "runner.autostart", { on: true });
		assert.equal(
			(await cmd({ ...signedOn, body: { on: false } })).error,
			"bad-signature",
		);
		await sleep(200);
		assert.equal(r.autoStart, true, "still on");

		got.length = 0;
		const ack = await cmd(
			await signEnvelope(key, "runner.autostart", { on: false }),
		);
		assert.deepEqual(ack.result, { autoStart: false });
		assert.equal(r.autoStart, false);
		assert.ok(got.some((f) => f.t === "status" && f.autoStart === false));
		const settings = JSON.parse(
			await readFile(join(fhPaths.stateDir, "settings.json"), "utf8"),
		);
		assert.equal(settings.autoStart, false);

		got.length = 0;
		raw({ t: "start", ticket: 5 });
		await sleep(300);
		assert.equal(
			got.filter((f) => f.t === "ticket").length,
			0,
			"did not even fetch the ticket",
		);
		assert.ok(log.includes("auto-start is paused; not starting ticket FOX-5"));
	});
});
