/**
 * FOX-81 in the runner: due resumes and the quota state are looked at every
 * `quotaRerunMs` (default RERUN_MS), not by a timer set for the moment a
 * resume is due; at start the runner looks once at once.
 *
 * A fake hub on loopback (takes any key as paired NOVA, answers every
 * ticket op ok and records what it gets) against a real runner with the
 * fake claude. A session is made by a first runner, which stops; then
 * quota.json gets a pending resume for it and a second runner starts on the
 * same state dir with a short (AC5) or long (AC6) re-run interval.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { generateSigningKey, type SigningKey, signEnvelope } from "@fox/shared";
import type WebSocket from "ws";
import { LEGACY_AGENT, writeAgents } from "../src/agents.ts";
import type { RunnerPaths } from "../src/paths.ts";
import { RESUME_TEXT } from "../src/quota.ts";
import { Runner, type RunnerOptions } from "../src/runner.ts";
import { homeIn, sleep, waitFor, wholeLines } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

type Frame = Record<string, unknown> & { at: number };

let wss: import("ws").WebSocketServer;
let port: number;
let sock: WebSocket | undefined;
let tmp: string;
let key: SigningKey;
let n = 0;
/** Every frame the fake hub got, with when (performance.now()). */
const got: Frame[] = [];

before(async () => {
	const { WebSocketServer } = await import("ws");
	wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	await new Promise((res) => wss.once("listening", res));
	port = (wss.address() as AddressInfo).port;
	wss.on("connection", (ws) => {
		sock = ws as unknown as WebSocket;
		ws.on("message", (d) => {
			const f = JSON.parse(String(d));
			got.push({ ...f, at: performance.now() });
			if (f.t === "hello")
				ws.send(
					JSON.stringify({ t: "auth.state", state: "paired", id: "nova" }),
				);
			if (f.t === "ticket")
				ws.send(
					JSON.stringify({
						t: "ticket.result",
						rid: f.rid,
						ok: true,
						result: {},
					}),
				);
		});
	});
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-quota-rerun-"));
	key = await generateSigningKey();
});

after(async () => {
	wss?.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
});

const runnerOpts = (
	paths: RunnerPaths,
	extra: Partial<RunnerOptions> = {},
): RunnerOptions => ({
	home: homeIn(tmp),
	paths,
	hubUrl: `ws://127.0.0.1:${port}`,
	hubHeaders: () => ({}),
	claude: { bin: process.execPath, prefixArgs: [FAKE] },
	log: () => {},
	...extra,
});

/** The user texts claude got in the session's out.jsonl. */
const userTexts = async (paths: RunnerPaths, sessionId: string) =>
	wholeLines(
		await readFile(
			join(paths.stateDir, "sessions", sessionId, "out.jsonl"),
			"utf8",
		),
	)
		.map((l) => JSON.parse(l))
		.filter((e) => e.type === "user")
		.map((e) =>
			typeof e.message.content === "string"
				? e.message.content
				: (e.message.content as { text?: string }[])
						.map((c) => c.text ?? "")
						.join(""),
		);

/**
 * A state dir with one finished session made by a runner that then
 * stopped. Returns its paths and the session id.
 */
async function sessionMade(): Promise<{
	paths: RunnerPaths;
	sessionId: string;
}> {
	const dir = join(tmp, `r${++n}`);
	const paths = {
		configDir: join(dir, "config"),
		stateDir: join(dir, "state"),
	};
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	// A runner from before FOX-177: its one claude agent.
	await writeAgents(paths.stateDir, [{ id: LEGACY_AGENT, kind: "claude" }]);
	await writeFile(
		join(paths.configDir, "devices.json"),
		JSON.stringify([
			{ kid: key.kid, pub: key.pub, name: "phone", pairedAt: "x" },
		]),
		{ mode: 0o600 },
	);
	const seen = got.length;
	const r = new Runner(runnerOpts(paths));
	await r.start();
	try {
		await waitFor(
			() => got.slice(seen).some((f) => f.t === "status") && sock,
			"first runner online",
		);
		const env = await signEnvelope(key, "session.create", {
			cwd: dir,
			prompt: "hello",
		});
		(sock as WebSocket).send(JSON.stringify({ t: "cmd", conn: "c1", env }));
		const ack = await waitFor(
			() =>
				got
					.slice(seen)
					.map(
						(f) =>
							f.env as
								| { type: string; body: Record<string, unknown> }
								| undefined,
					)
					.find((e) => e?.type === "ack" && e.body.re === env.id)?.body,
			"create ack",
		);
		assert.equal(ack.ok, true, String(ack.error));
		const sessionId = (ack.result as { sessionId: string }).sessionId;
		await waitFor(async () => {
			const out = await readFile(
				join(paths.stateDir, "sessions", sessionId, "out.jsonl"),
				"utf8",
			).catch(() => "");
			return out.includes('"type":"result"');
		}, "first turn done");
		return { paths, sessionId };
	} finally {
		await r.stop();
	}
}

/** quota.json with one pending resume of `sessionId` (ticket 7) due at `at`. */
async function pendingResume(
	paths: RunnerPaths,
	sessionId: string,
	at: number,
) {
	await writeFile(
		join(paths.stateDir, "quota.json"),
		JSON.stringify({
			windows: {},
			resumes: [{ sessionId, ticket: 7, authorization: "auth-fox81", at }],
			observedAt: Date.now(),
		}),
		{ mode: 0o600 },
	);
}

const resumeNotes = (from: number, sessionId: string) =>
	got
		.slice(from)
		.filter(
			(f) =>
				f.t === "ticket" &&
				f.op === "progress" &&
				f.session === sessionId &&
				/^runner: quota reset at/.test(
					String((f.args as { text?: string })?.text),
				),
		);

const quotaStatuses = (from: number) =>
	got
		.slice(from)
		.filter((f) => f.t === "status" && f.quota !== undefined)
		.map((f) => ({
			at: f.at,
			quota: f.quota as { ok: boolean; reason?: string },
		}));

describe("the runner looks at due resumes and quota on a fixed interval (FOX-81)", () => {
	test("a resume that falls due while the runner runs goes out on the next periodic re-run, not at its due moment: RESUME_TEXT to the session, the runner's progress note, a new quota status [FOX-81 AC5]", async () => {
		const { paths, sessionId } = await sessionMade();
		// Wide margins: a loaded machine (the full e2e run) starts slowly.
		const PERIOD = 10_000;
		const startAt = performance.now();
		await pendingResume(paths, sessionId, Date.now() + 3_600_000);
		const seen = got.length;
		const r = new Runner(runnerOpts(paths, { quotaRerunMs: PERIOD }));
		await r.start();
		try {
			const started = performance.now();
			await waitFor(
				() => quotaStatuses(seen).some((s) => s.quota.ok === false),
				"status: gate held by the pending resume",
			);
			// Due only now: the look at start must not be the one that finds it.
			const due = performance.now() + 3_000;
			const store = r.agents.get()?.quota;
			assert.ok(store);
			const [pending] = store.resumes;
			await store.addResume({ ...pending, at: Date.now() + 3_000 });
			// Past the due moment, well before the first interval tick.
			await sleep(due + 1_200 - performance.now());
			assert.ok(
				performance.now() < started + PERIOD - 500,
				"still before the tick",
			);
			assert.deepEqual(
				await userTexts(paths, sessionId),
				["hello"],
				"no resume at the due moment: it waits for the periodic re-run",
			);
			assert.equal(resumeNotes(seen, sessionId).length, 0, "no note yet");
			assert.equal(r.quota.resumes.length, 1, "still pending");

			// The first tick after the due moment.
			const texts = await waitFor(async () => {
				const x = await userTexts(paths, sessionId);
				return x.length === 2 && x;
			}, "the resume on the periodic re-run");
			assert.ok(
				performance.now() >= startAt + PERIOD - 50,
				`resumed on the tick, ${Math.round(performance.now() - startAt)}ms after start`,
			);
			assert.equal(texts[1], RESUME_TEXT);
			await waitFor(
				() => resumeNotes(seen, sessionId).length === 1,
				"the runner's progress note on the ticket",
			);
			const note = resumeNotes(seen, sessionId)[0];
			assert.equal(note.ticket, 7);
			assert.match(
				String((note.args as { text: string }).text),
				/^runner: quota reset at \d\d:\d\d/,
			);
			const after = await waitFor(
				() =>
					quotaStatuses(seen).find(
						(s) => s.at >= startAt + PERIOD - 50 && s.quota.ok === true,
					),
				"a new quota status (gate open) sent to the hub",
			);
			assert.equal(after.quota.reason, undefined);
			assert.equal(r.quota.resumes.length, 0);
		} finally {
			await r.stop();
		}
	});

	test("a resume that fell due while the runner was down goes out right at start, without waiting for the first interval [FOX-81 AC6]", async () => {
		const { paths, sessionId } = await sessionMade();
		const PERIOD = 60_000;
		await pendingResume(paths, sessionId, Date.now() - 1_000);
		const seen = got.length;
		const startAt = Date.now();
		const r = new Runner(runnerOpts(paths, { quotaRerunMs: PERIOD }));
		await r.start();
		try {
			const texts = await waitFor(
				async () => {
					const x = await userTexts(paths, sessionId);
					return x.length === 2 && x;
				},
				"the resume at start",
				10_000,
			);
			assert.ok(Date.now() - startAt < PERIOD / 2, "long before the interval");
			assert.equal(texts[1], RESUME_TEXT);
			await waitFor(
				() => resumeNotes(seen, sessionId).length === 1,
				"the runner's progress note",
				10_000,
			);
		} finally {
			await r.stop();
		}
	});
});
