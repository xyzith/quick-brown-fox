import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	parseBrowserFrame,
	parseHubToBrowserFrame,
	parseHubToRunnerFrame,
	parseRunnerFrame,
} from "../src/frames.ts";
import { generateSigningKey } from "../src/keys.ts";
import { parseCommandBody } from "../src/protocol.ts";
import { signRepoConfig } from "../src/repo-config.ts";

const SID = "0b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";

/** A hub → browser runner frame; each runner online with limit 1 unless it says so. */
function frame(...runners: Record<string, unknown>[]) {
	const name = (id: unknown) =>
		({ nova: "NOVA", rho: "Rho" })[String(id)] ?? String(id);
	return {
		t: "runner",
		runners: runners.map((r) => ({
			name: name(r.id),
			online: true,
			limit: 1,
			caps: { tickets: true, chat: true, "test-unit": true, "test-e2e": true },
			agents: [],
			...r,
		})),
		order: runners.map((r) => r.id),
		agentOrder: [{ runner: "nova", agent: "claude" }],
	};
}

describe("parseCommandBody", () => {
	test("session.create", () => {
		assert.deepEqual(
			parseCommandBody("session.create", { cwd: "/home/x", prompt: "hi" }),
			{ ok: true, body: { cwd: "/home/x", prompt: "hi" } },
		);
		// Relative = under the runner's home (FOX-59); never out of it.
		assert.equal(
			parseCommandBody("session.create", { cwd: "work/x", prompt: "hi" }).ok,
			true,
		);
		assert.equal(
			parseCommandBody("session.create", { cwd: "../x", prompt: "hi" }).ok,
			false,
		);
		assert.equal(
			parseCommandBody("session.create", { cwd: "/x", prompt: "" }).ok,
			false,
		);
		assert.equal(parseCommandBody("session.create", { cwd: "/x" }).ok, false);
	});

	test("session.create with a title (FOX-234)", () => {
		const p = (extra: object) =>
			parseCommandBody("session.create", { cwd: "/x", prompt: "hi", ...extra });
		assert.deepEqual(p({ title: "Plan: C" }), {
			ok: true,
			body: { cwd: "/x", prompt: "hi", title: "Plan: C" },
		});
		assert.equal(p({ title: "x".repeat(300) }).ok, true);
		assert.equal(p({ title: "x".repeat(301) }).ok, false);
		assert.equal(p({ title: "" }).ok, false);
		assert.equal(p({ title: 3 }).ok, false);
		// The runner names a ticket's session itself.
		assert.equal(p({ title: "T", ticket: 1 }).ok, false);
	});

	test("session.create with a worktree", () => {
		const p = (worktree: unknown) =>
			parseCommandBody("session.create", { cwd: "/x", prompt: "hi", worktree });
		assert.deepEqual(p({}), {
			ok: true,
			body: { cwd: "/x", prompt: "hi", worktree: {} },
		});
		assert.deepEqual(p({ base: "" }), {
			ok: true,
			body: { cwd: "/x", prompt: "hi", worktree: {} },
		});
		assert.deepEqual(p({ base: "main", extra: 1 }), {
			ok: true,
			body: { cwd: "/x", prompt: "hi", worktree: { base: "main" } },
		});
		assert.equal(p({ base: "--orphan" }).ok, false);
		assert.equal(p({ base: 3 }).ok, false);
		assert.equal(p(true).ok, false);
	});

	test("session.create as a manager", () => {
		const p = (o: Record<string, unknown>) =>
			parseCommandBody("session.create", { cwd: "/x", prompt: "hi", ...o });
		assert.deepEqual(p({ manager: true }), {
			ok: true,
			body: { cwd: "/x", prompt: "hi", manager: true },
		});
		assert.deepEqual(p({ manager: false }), {
			ok: true,
			body: { cwd: "/x", prompt: "hi" },
		});
		assert.equal(p({ manager: "yes" }).ok, false);
		assert.equal(p({ manager: true, worktree: {} }).ok, false);
	});

	test("session.create to write a repo's deploy script (FOX-131)", () => {
		const p = (extra: object) =>
			parseCommandBody("session.create", {
				cwd: "/x",
				prompt: "hi",
				...extra,
			});
		assert.deepEqual(p({ deployScript: true }), {
			ok: true,
			body: { cwd: "/x", prompt: "hi", deployScript: true },
		});
		assert.deepEqual(p({ deployScript: false }), {
			ok: true,
			body: { cwd: "/x", prompt: "hi" },
		});
		assert.equal(p({ deployScript: "yes" }).ok, false);
		for (const other of [
			{ manager: true },
			{ planner: true },
			{ worktree: {} },
			{ ticket: 3 },
		])
			assert.equal(p({ deployScript: true, ...other }).ok, false);
	});

	test("session.create to triage a repo's followups (FOX-362)", () => {
		const p = (extra: object) =>
			parseCommandBody("session.create", {
				cwd: "/x",
				prompt: "hi",
				...extra,
			});
		assert.deepEqual(p({ triage: true }), {
			ok: true,
			body: { cwd: "/x", prompt: "hi", triage: true },
		});
		assert.equal(p({ triage: "yes" }).ok, false);
		for (const other of [
			{ manager: true },
			{ planner: true },
			{ deployScript: true },
			{ worktree: {} },
			{ ticket: 3 },
			{ concept: 1 },
		])
			assert.equal(p({ triage: true, ...other }).ok, false);
	});

	test("session.create for a question about a report", () => {
		const p = (extra: object) =>
			parseCommandBody("session.create", {
				cwd: ".",
				prompt: "hi",
				...extra,
			});
		assert.deepEqual(p({ report: true }), {
			ok: true,
			body: { cwd: ".", prompt: "hi", report: true },
		});
		assert.equal(p({ report: "yes" }).ok, false);
		for (const other of [
			{ manager: true },
			{ planner: true },
			{ deployScript: true },
			{ triage: true },
			{ worktree: {} },
			{ ticket: 3 },
			{ concept: {} },
		])
			assert.equal(p({ report: true, ...other }).ok, false);
	});

	test("session.create as a planner", () => {
		const p = (o: Record<string, unknown>) =>
			parseCommandBody("session.create", { cwd: "/x", prompt: "hi", ...o });
		assert.deepEqual(p({ planner: true }), {
			ok: true,
			body: { cwd: "/x", prompt: "hi", planner: true },
		});
		assert.deepEqual(p({ planner: false }), {
			ok: true,
			body: { cwd: "/x", prompt: "hi" },
		});
		assert.equal(p({ planner: 1 }).ok, false);
		const both = p({ planner: true, manager: true });
		assert.equal(both.ok, false);
		assert.match(both.ok ? "" : both.error, /planner/);
		assert.equal(p({ planner: true, worktree: {} }).ok, false);
		assert.equal(p({ planner: true, ticket: 3 }).ok, false);
	});

	test("session.inspect", () => {
		assert.deepEqual(parseCommandBody("session.inspect", {}), {
			ok: true,
			body: {},
		});
		assert.deepEqual(parseCommandBody("session.inspect", { sessionId: SID }), {
			ok: true,
			body: { sessionId: SID },
		});
		assert.equal(
			parseCommandBody("session.inspect", { sessionId: "x" }).ok,
			false,
		);
	});

	test("session.mark (FOX-283)", () => {
		for (const marked of [true, false])
			assert.deepEqual(
				parseCommandBody("session.mark", { sessionId: SID, marked, x: 1 }),
				{ ok: true, body: { sessionId: SID, marked } },
			);
		assert.equal(
			parseCommandBody("session.mark", { sessionId: SID }).ok,
			false,
		);
		assert.equal(
			parseCommandBody("session.mark", { sessionId: "x", marked: true }).ok,
			false,
		);
	});

	test("session.close", () => {
		assert.deepEqual(
			parseCommandBody("session.close", { sessionId: SID, x: 1 }),
			{ ok: true, body: { sessionId: SID } },
		);
		assert.deepEqual(
			parseCommandBody("session.close", { sessionId: SID, interrupt: true }),
			{ ok: true, body: { sessionId: SID, interrupt: true } },
		);
		assert.deepEqual(
			parseCommandBody("session.close", { sessionId: SID, interrupt: "yes" }),
			{ ok: true, body: { sessionId: SID } },
		);
		assert.equal(
			parseCommandBody("session.close", { sessionId: "x" }).ok,
			false,
		);
	});

	test("session.send", () => {
		assert.equal(
			parseCommandBody("session.send", { sessionId: SID, text: "t" }).ok,
			true,
		);
		assert.equal(
			parseCommandBody("session.send", { sessionId: SID, text: 1 }).ok,
			false,
		);
	});

	test("sessionId must be a UUID (it becomes a path on NOVA)", () => {
		for (const sessionId of ["s", "../../etc", `${SID}/x`, SID.toUpperCase()])
			assert.equal(
				parseCommandBody("session.send", { sessionId, text: "t" }).ok,
				false,
				sessionId,
			);
	});

	test("session.answer", () => {
		const RID = "f788c96a-544f-4f1e-bab2-9752e41a7d72";
		assert.deepEqual(
			parseCommandBody("session.answer", {
				sessionId: SID,
				requestId: RID,
				decision: "allow",
				answers: { "Which color?": "Blue" },
				extra: 1,
			}),
			{
				ok: true,
				body: {
					sessionId: SID,
					requestId: RID,
					decision: "allow",
					answers: { "Which color?": "Blue" },
				},
			},
		);
		assert.deepEqual(
			parseCommandBody("session.answer", {
				sessionId: SID,
				requestId: RID,
				decision: "deny",
				message: "skip",
			}),
			{
				ok: true,
				body: {
					sessionId: SID,
					requestId: RID,
					decision: "deny",
					message: "skip",
				},
			},
		);
		for (const bad of [
			{ sessionId: SID, requestId: RID, decision: "maybe" },
			{ sessionId: SID, requestId: "", decision: "allow" },
			{ sessionId: SID, requestId: RID, decision: "allow", answers: { q: 1 } },
			{ sessionId: SID, requestId: RID, decision: "allow", answers: ["a"] },
			{
				sessionId: SID,
				requestId: RID,
				decision: "allow",
				answers: Object.fromEntries(
					Array.from({ length: 21 }, (_, i) => [`q${i}`, "a"]),
				),
			},
			{ sessionId: "x", requestId: RID, decision: "allow" },
		])
			assert.equal(
				parseCommandBody("session.answer", bad).ok,
				false,
				JSON.stringify(bad).slice(0, 80),
			);
	});

	test("session.list takes an empty body", () => {
		assert.deepEqual(parseCommandBody("session.list", {}), {
			ok: true,
			body: {},
		});
	});

	test("session.history", () => {
		assert.deepEqual(
			parseCommandBody("session.history", { sessionId: SID, fromSeq: 3 }),
			{
				ok: true,
				body: { sessionId: SID, fromSeq: 3 },
			},
		);
		assert.deepEqual(parseCommandBody("session.history", { sessionId: SID }), {
			ok: true,
			body: { sessionId: SID, fromSeq: 0 },
		});
		for (const fromSeq of [-1, 1.5, "2"])
			assert.equal(
				parseCommandBody("session.history", { sessionId: SID, fromSeq }).ok,
				false,
				String(fromSeq),
			);
		assert.equal(
			parseCommandBody("session.history", { sessionId: "x" }).ok,
			false,
		);
	});

	test("session.history before a seq, or the end (FOX-240)", () => {
		for (const before of [0, 7, "end"])
			assert.deepEqual(
				parseCommandBody("session.history", { sessionId: SID, before }),
				{ ok: true, body: { sessionId: SID, before } },
			);
		for (const bad of [
			{ before: -1 },
			{ before: 1.5 },
			{ before: "start" },
			{ before: null },
			{ before: 7, fromSeq: 0 },
		])
			assert.equal(
				parseCommandBody("session.history", { sessionId: SID, ...bad }).ok,
				false,
				JSON.stringify(bad),
			);
	});

	test("pair.request", () => {
		assert.equal(
			parseCommandBody("pair.request", { pub: "p", name: "phone" }).ok,
			true,
		);
		assert.equal(
			parseCommandBody("pair.request", { pub: "p", name: "x".repeat(65) }).ok,
			false,
		);
	});

	test("pair.cancel carries nothing", () => {
		assert.deepEqual(parseCommandBody("pair.cancel", { pub: "p" }), {
			ok: true,
			body: {},
		});
	});

	test("unknown type", () => {
		assert.deepEqual(parseCommandBody("shell.exec", {}), {
			ok: false,
			error: "unknown command shell.exec",
		});
	});

	test("extra fields are dropped", () => {
		const r = parseCommandBody("session.send", {
			sessionId: SID,
			text: "t",
			cwd: "/",
		});
		assert.deepEqual(r, { ok: true, body: { sessionId: SID, text: "t" } });
	});
});

describe("frames", () => {
	const env = {
		v: 1,
		id: "i",
		ts: 1,
		from: "k",
		type: "x",
		body: {},
		sig: "s",
	};

	test("runner → hub", () => {
		assert.deepEqual(
			parseRunnerFrame(
				JSON.stringify({ t: "hello", runnerPub: "p", protocol: 1 }),
			),
			{
				t: "hello",
				runnerPub: "p",
				protocol: 1,
			},
		);
		assert.deepEqual(parseRunnerFrame(JSON.stringify({ t: "send", env })), {
			t: "send",
			env,
		});
		assert.deepEqual(
			parseRunnerFrame(JSON.stringify({ t: "send", to: "c1", env })),
			{
				t: "send",
				to: "c1",
				env,
			},
		);
		assert.equal(parseRunnerFrame("{"), undefined);
		assert.equal(
			parseRunnerFrame(JSON.stringify({ t: "cmd", env })),
			undefined,
		);
		assert.equal(
			parseRunnerFrame(JSON.stringify({ t: "send", env: { ...env, sig: 1 } })),
			undefined,
		);
	});

	test("ticket frames: id required except for draft.create and planner.closed", () => {
		const f = (o: Record<string, unknown>) =>
			parseRunnerFrame(
				JSON.stringify({ t: "ticket", rid: "r", session: "s", args: {}, ...o }),
			);
		assert.deepEqual(f({ op: "progress", ticket: 2 }), {
			t: "ticket",
			rid: "r",
			ticket: 2,
			session: "s",
			op: "progress",
			args: {},
		});
		assert.equal(f({ op: "progress" }), undefined);
		assert.equal(f({ op: "draft.update" }), undefined);
		assert.deepEqual(f({ op: "draft.update", ticket: 4 })?.t, "ticket");
		assert.deepEqual(f({ op: "draft.create" }), {
			t: "ticket",
			rid: "r",
			session: "s",
			op: "draft.create",
			args: {},
		});
		assert.equal(f({ op: "draft.create", ticket: 1 }), undefined);
		assert.equal(f({ op: "draft.create", ticket: "x" }), undefined);
		assert.equal(f({ op: "planner.closed" })?.t, "ticket");
		assert.equal(f({ op: "planner.closed", ticket: 1 }), undefined);
		assert.equal(f({ op: "repo.propose" })?.t, "ticket");
	});

	test("browser → hub", () => {
		assert.deepEqual(parseBrowserFrame(JSON.stringify({ t: "cmd", env })), {
			t: "cmd",
			env,
		});
		assert.equal(
			parseBrowserFrame(JSON.stringify({ t: "send", env })),
			undefined,
		);
		assert.equal(parseBrowserFrame("null"), undefined);
	});

	test("ping / pong both ways", () => {
		const ping = JSON.stringify({ t: "ping" });
		const pong = JSON.stringify({ t: "pong" });
		assert.deepEqual(parseRunnerFrame(ping), { t: "ping" });
		assert.deepEqual(parseBrowserFrame(ping), { t: "ping" });
		assert.deepEqual(parseHubToRunnerFrame(pong), { t: "pong" });
		assert.deepEqual(parseHubToBrowserFrame(pong), { t: "pong" });
		assert.equal(parseRunnerFrame(pong), undefined);
		assert.equal(parseHubToBrowserFrame(ping), undefined);
	});

	test("hub → runner / browser", () => {
		assert.deepEqual(
			parseHubToRunnerFrame(JSON.stringify({ t: "cmd", conn: "c", env })),
			{
				t: "cmd",
				conn: "c",
				env,
			},
		);
		assert.deepEqual(
			parseHubToBrowserFrame(
				JSON.stringify({ t: "runner", runners: [], order: [], agentOrder: [] }),
			),
			{ t: "runner", runners: [], order: [], agentOrder: [] },
		);
		assert.deepEqual(
			parseHubToBrowserFrame(JSON.stringify({ t: "evt", env })),
			{ t: "evt", env },
		);
	});

	test("oversized frames are refused", () => {
		const big = JSON.stringify({
			t: "cmd",
			env: { ...env, body: { x: "a".repeat(1_100_000) } },
		});
		assert.equal(parseBrowserFrame(big), undefined);
	});
});

describe("scheduling frames", () => {
	test("runner status, hub start; nothing else from the hub reaches a session", () => {
		assert.deepEqual(
			parseRunnerFrame(JSON.stringify({ t: "status", autoStart: false })),
			{ t: "status", autoStart: false },
		);
		assert.equal(
			parseRunnerFrame(JSON.stringify({ t: "status", autoStart: "no" })),
			undefined,
		);
		assert.deepEqual(
			parseRunnerFrame(
				JSON.stringify({
					t: "status",
					autoStart: true,
					quota: { ok: false, resetsAt: 5, reason: "five_hour", x: 1 },
				}),
			),
			{
				t: "status",
				autoStart: true,
				quota: { ok: false, resetsAt: 5, reason: "five_hour" },
			},
		);
		// FOX-43: windows kept when well-formed, bad entries dropped.
		assert.deepEqual(
			parseRunnerFrame(
				JSON.stringify({
					t: "status",
					autoStart: true,
					quota: {
						ok: true,
						windows: {
							five_hour: { utilization: 0.7, resetsAt: 1000, status: "x" },
							seven_day: { utilization: 0.325, resetsAt: 2000 },
							bad: { utilization: "1", resetsAt: 3 },
							neg: { utilization: -1, resetsAt: 3 },
							nores: { utilization: 0.1 },
							["__proto__"]: { utilization: 0.5, resetsAt: 3 },
							["x".repeat(41)]: { utilization: 0.1, resetsAt: 3 },
						},
					},
				}),
			),
			{
				t: "status",
				autoStart: true,
				quota: {
					ok: true,
					windows: {
						five_hour: { utilization: 0.7, resetsAt: 1000 },
						seven_day: { utilization: 0.325, resetsAt: 2000 },
					},
				},
			},
		);
		for (const windows of [[], "x", { a: { utilization: "1", resetsAt: 1 } }])
			assert.deepEqual(
				parseHubToBrowserFrame(
					JSON.stringify(frame({ id: "nova", quota: { ok: true, windows } })),
				),
				frame({ id: "nova", quota: { ok: true } }),
			);
		assert.deepEqual(
			parseHubToRunnerFrame(JSON.stringify({ t: "start", ticket: 4, x: 1 })),
			{ t: "start", ticket: 4 },
		);
		// A 續工 (FOX-120) says so; only `true` counts.
		assert.deepEqual(
			parseHubToRunnerFrame(
				JSON.stringify({ t: "start", ticket: 4, resume: true }),
			),
			{ t: "start", ticket: 4, resume: true },
		);
		assert.deepEqual(
			parseHubToRunnerFrame(
				JSON.stringify({ t: "start", ticket: 4, resume: "yes" }),
			),
			{ t: "start", ticket: 4 },
		);
		// FOX-102: a cancel hint names its ticket only.
		assert.deepEqual(
			parseHubToRunnerFrame(
				JSON.stringify({ t: "cancelled", ticket: 7, x: 1 }),
			),
			{ t: "cancelled", ticket: 7 },
		);
		// FOX-195: a planned hint names its session only.
		assert.deepEqual(
			parseHubToRunnerFrame(
				JSON.stringify({ t: "planned", session: "s", x: 1 }),
			),
			{ t: "planned", session: "s" },
		);
		for (const f of [
			{ t: "cancelled", ticket: 0 },
			{ t: "cancelled", ticket: "7" },
			{ t: "planned" },
			{ t: "planned", session: 7 },
			{ t: "start", ticket: 0 },
			{ t: "start", ticket: "4" },
			{ t: "send", sessionId: "s", text: "continue" },
			{ t: "resume", sessionId: "s" },
			{ t: "session.send", sessionId: "s", text: "continue" },
			{ t: "autostart", on: false },
		])
			assert.equal(
				parseHubToRunnerFrame(JSON.stringify(f)),
				undefined,
				JSON.stringify(f),
			);
		assert.deepEqual(
			parseHubToBrowserFrame(
				JSON.stringify(frame({ id: "nova", runnerPub: "p", autoStart: true })),
			),
			frame({ id: "nova", runnerPub: "p", autoStart: true }),
		);
		assert.deepEqual(parseCommandBody("runner.autostart", { on: false }), {
			ok: true,
			body: { on: false },
		});
		assert.equal(parseCommandBody("runner.autostart", { on: 1 }).ok, false);
	});

	test("runner.retention takes whole days 0..3650; the status frame and the view carry them (FOX-108)", () => {
		assert.deepEqual(parseCommandBody("runner.retention", { days: 0 }), {
			ok: true,
			body: { days: 0 },
		});
		for (const days of [-1, 1.5, 3651, "30", undefined])
			assert.equal(parseCommandBody("runner.retention", { days }).ok, false);
		const st = (retentionDays: unknown) =>
			parseRunnerFrame(
				JSON.stringify({ t: "status", autoStart: true, retentionDays }),
			);
		assert.deepEqual(st(7), { t: "status", autoStart: true, retentionDays: 7 });
		assert.deepEqual(st(-2), { t: "status", autoStart: true });
	});

	test("the status frame carries claudeVersion: a non-empty string, capped (FOX-223)", () => {
		const version = (claudeVersion: unknown) => {
			const f = parseRunnerFrame(
				JSON.stringify({ t: "status", autoStart: true, claudeVersion }),
			);
			return f?.t === "status" ? f.claudeVersion : assert.fail("no status");
		};
		assert.equal(version("9.8.1"), "9.8.1");
		assert.equal(version("9".repeat(100))?.length, 40);
		for (const bad of ["", 9, null]) assert.equal(version(bad), undefined);
	});
});

describe("Rho runner frames", () => {
	test("status env: strings only, capped", () => {
		assert.deepEqual(
			parseRunnerFrame(
				JSON.stringify({
					t: "status",
					autoStart: true,
					env: {
						claude: "claude: not found",
						repos: { "other-repo": "not a git repo", bad: 3, "": "x" },
						x: 1,
					},
				}),
			),
			{
				t: "status",
				autoStart: true,
				env: {
					claude: "claude: not found",
					repos: { "other-repo": "not a git repo" },
				},
			},
		);
		assert.deepEqual(
			parseRunnerFrame(
				JSON.stringify({ t: "status", autoStart: true, env: {} }),
			),
			{ t: "status", autoStart: true, env: {} },
		);
		assert.deepEqual(
			parseRunnerFrame(
				JSON.stringify({
					t: "status",
					autoStart: true,
					env: { claude: 5, repos: [1] },
				}),
			),
			{ t: "status", autoStart: true, env: {} },
		);
		assert.deepEqual(
			parseRunnerFrame(
				JSON.stringify({ t: "status", autoStart: true, env: "bad" }),
			),
			{ t: "status", autoStart: true },
		);
		const long = parseRunnerFrame(
			JSON.stringify({
				t: "status",
				autoStart: true,
				env: { claude: "a".repeat(2000) },
			}),
		);
		assert.equal(
			long?.t === "status" ? long.env?.claude?.length : undefined,
			500,
		);
	});

	test("hub → browser runner frame: a list of runners, each checked (FOX-106)", () => {
		assert.deepEqual(
			parseHubToBrowserFrame(
				JSON.stringify(
					frame(
						{ id: "nova", online: false },
						{
							id: "lab",
							name: "Lab",
							autoStart: true,
							quota: { ok: false, resetsAt: 9, reason: "five_hour" },
							env: { repos: { "other-repo": "missing" } },
							x: 1,
						},
					),
				),
			),
			frame(
				{ id: "nova", online: false },
				{
					id: "lab",
					name: "Lab",
					autoStart: true,
					quota: { ok: false, resetsAt: 9, reason: "five_hour" },
					env: { repos: { "other-repo": "missing" } },
				},
			),
		);
		// A malformed runner spoils the frame; so does a bad order.
		for (const bad of [
			frame({ id: "nova", online: "y" }),
			frame({ id: "Bad id" }),
			frame({ id: "nova", limit: 9 }),
			{ ...frame({ id: "nova" }), order: ["nova", "nova"] },
			{ ...frame({ id: "nova" }), agentOrder: [{ runner: "nova" }] },
			{
				...frame({ id: "nova" }),
				agentOrder: Array(2).fill({ runner: "nova", agent: "claude" }),
			},
		])
			assert.equal(parseHubToBrowserFrame(JSON.stringify(bad)), undefined);
	});
});

describe("DeviceConn runner list", () => {
	test("keeps the relayed runners; offline when the socket drops", async () => {
		const { DeviceConn } = await import("../src/device.ts");
		const { generateSigningKey } = await import("../src/keys.ts");
		const d = new DeviceConn(await generateSigningKey());
		const seen: boolean[] = [];
		d.onStatus((s) => seen.push(s.online));
		d.attach(() => {});
		await d.receive(
			JSON.stringify(
				frame({ id: "nova", online: false }, { id: "rho", autoStart: true }),
			),
		);
		assert.equal(d.runner("rho")?.autoStart, true);
		assert.equal(d.status.online, true);
		assert.equal(d.nameOf("rho"), "Rho");
		d.attach(undefined);
		assert.equal(d.isOnline("rho"), false);
		assert.equal(d.nameOf("rho"), "Rho", "names stay");
		assert.deepEqual(seen, [true, false]);
	});
});

describe("DeviceConn with two runners (FOX-44)", () => {
	test("pins a runner key on first sight; routes by session; only the target answers; the first claim wins; cmd.error fails a pending command (FOX-106: every runner alike)", async (t) => {
		// The command timers are unref'd: keep the loop alive while they run.
		const alive = setInterval(() => {}, 1000);
		t.after(() => clearInterval(alive));
		const { DeviceConn } = await import("../src/device.ts");
		const { generateSigningKey } = await import("../src/keys.ts");
		const { signEnvelope } = await import("../src/envelope.ts");
		const nova = await generateSigningKey();
		const rho = await generateSigningKey();
		const pinned: string[][] = [];
		const d = new DeviceConn(
			await generateSigningKey(),
			[{ id: "nova", pub: nova.pub }],
			{ onPins: (p) => pinned.push(p.map((x) => x.pub)) },
		);
		const sent: {
			env: { id: string; body: { runner?: string } };
			to?: string;
		}[] = [];
		d.attach((raw) => sent.push(JSON.parse(raw)));
		const status = (rhoPub: string) =>
			d.receive(
				JSON.stringify({
					...frame(
						{ id: "nova", runnerPub: nova.pub },
						{ id: "rho", runnerPub: rhoPub },
					),
					pick: "rho",
				}),
			);
		await status(rho.pub);
		assert.deepEqual(pinned.at(-1), [nova.pub, rho.pub]);
		assert.equal(d.trusted("rho"), true);
		assert.equal(d.paired("nova"), false, "it does not say who gave the key");
		assert.equal(d.maybePaired("nova"), true);
		assert.equal(d.maybePaired("rho"), false, "its key is the hub's word");
		const renamed = new DeviceConn(await generateSigningKey(), [
			{ id: "nova", name: "Old", pub: nova.pub, via: "pairing" },
		]);
		renamed.attach(() => {});
		await renamed.receive(
			JSON.stringify(frame({ id: "nova", runnerPub: nova.pub })),
		);
		assert.equal(renamed.pins[0].name, renamed.nameOf("nova"));
		assert.equal(renamed.paired("nova"), true);
		const from = async (
			key: typeof nova,
			type: "ack" | "session.state",
			body: unknown,
		) =>
			d.receive(
				JSON.stringify({
					t: "evt",
					env: await signEnvelope(key, type as never, body as never),
				}),
			);
		const next = () =>
			new Promise<(typeof sent)[number]>((r) => {
				const n = sent.length;
				const t = setInterval(() => {
					if (sent.length > n) {
						clearInterval(t);
						r(sent[n]);
					}
				}, 1);
			});

		// A new session goes auto; the Rho's ack answers it and names it.
		let f = next();
		const create = d.command("session.create", {
			cwd: "/x",
			prompt: "p",
			planner: true,
		});
		const c = await f;
		// The hub's pick, signed into the body.
		assert.equal(c.to, "rho");
		assert.equal(c.env.body.runner, "rho");
		await from(rho, "ack", {
			re: c.env.id,
			ok: true,
			result: { sessionId: "S" },
		});
		assert.equal((await create).ok, true);
		assert.equal(d.runnerOf("S"), "rho");

		// Its commands go to the Rho; NOVA's signature cannot answer them.
		f = next();
		const send = d.command("session.send", { sessionId: "S", text: "x" }, 300);
		const s = await f;
		assert.equal(s.to, "rho");
		await from(nova, "ack", {
			re: s.env.id,
			ok: true,
			result: { sessionId: "N1" },
		});
		await assert.rejects(send, /no answer/);
		assert.equal(d.runnerOf("N1"), undefined, "a refused ack teaches nothing");

		// A command sent to NOVA is not answered by the Rho; one naming no
		// runner goes where the hub's order puts it (FOX-59), so either may.
		f = next();
		const toNova = d.command("runner.autostart", { on: true }, 300, "nova");
		const a = await f;
		assert.equal(a.to, "nova");
		await from(rho, "ack", { re: a.env.id, ok: true });
		await assert.rejects(toNova, /no answer/);
		f = next();
		const auto = d.command("runner.autostart", { on: true }, 300);
		const b = await f;
		assert.equal(b.to, undefined);
		await from(rho, "ack", { re: b.env.id, ok: true });
		assert.equal((await auto).ok, true);

		// The Rho names a session first; a later claim by NOVA changes nothing.
		await from(rho, "session.state", { sessionId: "N2", session: null });
		assert.equal(d.runnerOf("N2"), "rho");
		await from(nova, "session.state", { sessionId: "N2", session: null });
		assert.equal(d.runnerOf("N2"), "rho");

		// The hub's cmd.error fails it at once.
		f = next();
		const list = d.command("session.list", {});
		const l = await f;
		await d.receive(
			JSON.stringify({ t: "cmd.error", re: l.env.id, error: "NOVA 離線" }),
		);
		assert.deepEqual(await list, {
			re: l.env.id,
			ok: false,
			error: "NOVA 離線",
		});

		// Another Rho key: not trusted, nothing goes to the Rho, new sessions stay on NOVA.
		const other = await generateSigningKey();
		await status(other.pub);
		assert.deepEqual(d.status.mismatch, ["rho"]);
		assert.equal(d.trusted("rho"), false);
		const refused = await d.command("session.send", {
			sessionId: "S",
			text: "x",
		});
		assert.equal(refused.ok, false);
		assert.match(refused.error ?? "", /key of Rho differs/);
		f = next();
		void d
			.command("session.create", { cwd: "/x", prompt: "p", planner: true }, 50)
			.catch(() => {});
		const n = await f;
		assert.equal(n.to, "nova");
		assert.equal(n.env.body.runner, "nova");
		await d.trust("rho");
		assert.equal(d.trusted("rho"), true);
		assert.deepEqual(pinned.at(-1), [nova.pub, other.pub]);
	});
});

test("DeviceConn.read gives up once its runner is offline or the socket is down; another runner going leaves it waiting (FOX-259)", async () => {
	const { DeviceConn, ReadCutOff } = await import("../src/device.ts");
	const { generateSigningKey } = await import("../src/keys.ts");
	const { signEnvelope } = await import("../src/envelope.ts");
	const nova = await generateSigningKey();
	const rho = await generateSigningKey();
	const d = new DeviceConn(await generateSigningKey());
	const status = (novaOn: boolean, rhoOn: boolean) =>
		d.receive(
			JSON.stringify(
				frame(
					{ id: "nova", online: novaOn, runnerPub: nova.pub },
					{ id: "rho", online: rhoOn, runnerPub: rho.pub },
				),
			),
		);
	/** A read sent to nova; settles as [result] or [undefined, error]. */
	const read = async () => {
		const sent = Promise.withResolvers<string>();
		d.attach((raw) => sent.resolve(JSON.parse(raw).env.id));
		await status(true, true);
		const done = d
			.read<string, "session.list">("session.list", {}, "nova")
			.then(
				(r) => [r],
				(e) => [undefined, e],
			);
		return { id: await sent.promise, done };
	};
	const offline = await read();
	await status(false, true);
	assert.ok((await offline.done)[1] instanceof ReadCutOff);
	const down = await read();
	d.attach(undefined);
	assert.ok((await down.done)[1] instanceof ReadCutOff);
	const answered = await read();
	await status(true, false);
	const ack = { re: answered.id, ok: true, result: "here" };
	const env = await signEnvelope(nova, "ack", ack);
	await d.receive(JSON.stringify({ t: "evt", env }));
	assert.deepEqual(await answered.done, ["here"]);
});

test("session.create takes a runner id (#44, FOX-106)", () => {
	const c = { cwd: "/x", prompt: "p", planner: true };
	assert.deepEqual(
		parseCommandBody("session.create", { ...c, runner: "rho" }),
		{
			ok: true,
			body: { ...c, runner: "rho" },
		},
	);
	assert.equal(
		parseCommandBody("session.create", { ...c, runner: "Not an id" }).ok,
		false,
	);
});

test("status and runner frames carry the tickets being accepted (FOX-96)", () => {
	const status = (accepting: unknown) =>
		parseRunnerFrame(
			JSON.stringify({ t: "status", autoStart: true, accepting }),
		);
	assert.deepEqual(status([7, 12]), {
		t: "status",
		autoStart: true,
		accepting: [7, 12],
	});
	// Empty, malformed or oversized: no list, the rest of the frame kept.
	for (const bad of [[], [0], [1.5], ["7"], "7", Array(51).fill(1)])
		assert.deepEqual(status(bad), { t: "status", autoStart: true });
	assert.deepEqual(
		parseHubToBrowserFrame(
			JSON.stringify(
				frame(
					{ id: "nova", accepting: [3] },
					{ id: "rho", accepting: [4, -1] },
				),
			),
		),
		frame({ id: "nova", accepting: [3] }, { id: "rho" }),
	);
});

test("status and runner frames carry which of them wait their turn (FOX-214)", () => {
	const status = (acceptQueued: unknown) =>
		parseRunnerFrame(
			JSON.stringify({
				t: "status",
				autoStart: true,
				accepting: [7, 12],
				acceptQueued,
			}),
		);
	const plain = { t: "status", autoStart: true, accepting: [7, 12] };
	assert.deepEqual(status([12]), { ...plain, acceptQueued: [12] });
	for (const bad of [[], ["12"], 12]) assert.deepEqual(status(bad), plain);
	const views = frame({ id: "nova", accepting: [3, 4], acceptQueued: [4] });
	assert.deepEqual(parseHubToBrowserFrame(JSON.stringify(views)), views);
});

test("runner.shutdown takes no fields; status and runner frames carry how much is busy (FOX-262)", () => {
	assert.deepEqual(parseCommandBody("runner.shutdown", { x: 1 }), {
		ok: true,
		body: {},
	});
	const status = (shutdown: unknown) =>
		parseRunnerFrame(
			JSON.stringify({ t: "status", autoStart: false, shutdown }),
		);
	const plain = { t: "status", autoStart: false };
	for (const busy of [0, 3])
		assert.deepEqual(status({ busy }), { ...plain, shutdown: { busy } });
	for (const bad of [true, {}, { busy: -1 }, { busy: 1.5 }, { busy: "2" }])
		assert.deepEqual(status(bad), plain);
	const views = frame({ id: "nova", shutdown: { busy: 2 } }, { id: "rho" });
	assert.deepEqual(parseHubToBrowserFrame(JSON.stringify(views)), views);
});

test("runner.update takes no fields; status and runner frames carry what the update waits for, or why it failed (FOX-416)", () => {
	assert.deepEqual(parseCommandBody("runner.update", { x: 1 }), {
		ok: true,
		body: {},
	});
	const plain = { t: "status", autoStart: false };
	const update = (v: unknown) => {
		const f = parseRunnerFrame(JSON.stringify({ ...plain, update: v }));
		return (f as { update?: unknown } | undefined)?.update;
	};
	for (const good of [
		{ busy: 0 },
		{ busy: 2, pausing: true },
		{ busy: 1, failed: "uncommitted changes" },
	])
		assert.deepEqual(update(good), good);
	assert.deepEqual(update({ busy: 1, pausing: "yes", failed: 3 }), { busy: 1 });
	assert.deepEqual(update({ busy: 1, pausing: true, failed: "old" }), {
		busy: 1,
		pausing: true,
	});
	for (const bad of [true, {}, { busy: -1 }, { failed: "x" }])
		assert.equal(update(bad), undefined);
	const views = frame(
		{ id: "nova", update: { busy: 2, pausing: true } },
		{ id: "rho" },
	);
	assert.deepEqual(parseHubToBrowserFrame(JSON.stringify(views)), views);
});

describe("test.job frame (FOX-122)", () => {
	test("hub → runner: checked; files only as strings; anything else dropped", () => {
		const f = {
			t: "test.job",
			job: "0b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b",
			ticket: 7,
			repo: "fox",
			commit: "b".repeat(40),
			kind: "e2e",
			files: ["runner/test/e2e-x.test.ts"],
			authorization: { v: 1 },
		};
		assert.deepEqual(parseHubToRunnerFrame(JSON.stringify(f)), f);
		for (const bad of [
			{ kind: "perf" },
			{ commit: "nope" },
			{ ticket: 0 },
			{ files: [1] },
			{ job: "x:refs/heads/main" },
		])
			assert.equal(
				parseHubToRunnerFrame(JSON.stringify({ ...f, ...bad })),
				undefined,
			);
	});
});

describe("deploy frames (FOX-347)", () => {
	const job = "0b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
	const parse = (f: object) => parseHubToRunnerFrame(JSON.stringify(f));

	test("deploy.job is checked; anything else dropped", () => {
		const f = {
			t: "deploy.job",
			job,
			ticket: 7,
			repo: "fox",
			commit: "b".repeat(40),
			from: "nova",
		};
		assert.deepEqual(parse(f), f);
		assert.deepEqual(parse({ ...f, script: "x" }), f);
		for (const bad of [
			{ job: "../x" },
			{ ticket: 0 },
			{ repo: undefined },
			{ commit: "main" },
			{ from: 1 },
		])
			assert.equal(parse({ ...f, ...bad }), undefined);
	});

	test("deploy.state: running without ok, over with it", () => {
		const f = { t: "deploy.state", job, from: "rho" };
		assert.deepEqual(parse(f), f);
		const over = { ...f, ok: false, text: "exit 7" };
		assert.deepEqual(parse(over), over);
		assert.equal(parse({ ...over, job: "x" }), undefined);
	});
});

test("session.allowTickets takes only a session id (FOX-145)", () => {
	const sessionId = "0b4c7f0e-6a51-4d3c-9a43-0f6f4e0f8b21";
	assert.deepEqual(parseCommandBody("session.allowTickets", { sessionId }), {
		ok: true,
		body: { sessionId },
	});
	assert.equal(
		parseCommandBody("session.allowTickets", { sessionId: "nope" }).ok,
		false,
	);
	assert.equal(parseCommandBody("session.allowTickets", {}).ok, false);
});

describe("DeviceConn new session by repo (FOX-149)", () => {
	test("signs in the pick only when it handles the cwd's repo, else the next that does", async () => {
		const { DeviceConn } = await import("../src/device.ts");
		const { generateSigningKey } = await import("../src/keys.ts");
		const nova = await generateSigningKey();
		const rho = await generateSigningKey();
		const d = new DeviceConn(await generateSigningKey(), [
			{ id: "nova", pub: nova.pub },
			{ id: "rho", pub: rho.pub },
		]);
		d.repos = [
			{ name: "fox", path: "work/fox" },
			{ name: "win-app", path: "work/win-app" },
		];
		const sent: { env: { body: { runner?: string } }; to?: string }[] = [];
		d.attach((raw) => sent.push(JSON.parse(raw)));
		await d.receive(
			JSON.stringify({
				...frame(
					{ id: "rho", runnerPub: rho.pub, repoOff: ["win-app"] },
					{ id: "nova", runnerPub: nova.pub },
				),
				pick: "rho",
			}),
		);
		const to = async (cwd: string) => {
			const n = sent.length;
			void d
				.command("session.create", { cwd, prompt: "p" }, 50)
				.catch(() => {});
			while (sent.length === n) await new Promise((r) => setTimeout(r, 1));
			const f = sent[n];
			assert.equal(f.env.body.runner, f.to);
			return f.to;
		};
		assert.equal(await to("work/win-app"), "nova");
		assert.equal(await to("work/win-app/sub"), "nova");
		assert.equal(await to("work/fox"), "rho");
		assert.equal(await to("/elsewhere"), "rho");
	});
});

test("repo.init takes only a signed repo config (FOX-182)", async () => {
	const key = await generateSigningKey();
	const config = await signRepoConfig(key, {
		name: "app",
		url: "/srv/git/app.git",
		path: "work/app",
		deploy: "",
	});
	assert.deepEqual(parseCommandBody("repo.init", { config }), {
		ok: true,
		body: { config },
	});
	for (const bad of [{}, { config: { ...config, type: "x" } }, { config: 1 }])
		assert.equal(parseCommandBody("repo.init", bad).ok, false);
});

test("repo.lore and repo.read need a repo, repo.read a path too (FOX-305)", () => {
	const read = { repo: "app", path: "lore/world.md" };
	assert.deepEqual(parseCommandBody("repo.lore", { repo: "app" }), {
		ok: true,
		body: { repo: "app" },
	});
	assert.deepEqual(parseCommandBody("repo.read", read), {
		ok: true,
		body: read,
	});
	assert.equal(parseCommandBody("repo.lore", {}).ok, false);
	for (const bad of [
		{ repo: "app" },
		{ path: "lore/a.md" },
		{ ...read, path: 1 },
	])
		assert.equal(parseCommandBody("repo.read", bad).ok, false);
});

test("repo.gallery needs a repo; repo.read takes a commit and a part", () => {
	assert.deepEqual(parseCommandBody("repo.gallery", { repo: "app" }), {
		ok: true,
		body: { repo: "app" },
	});
	assert.equal(parseCommandBody("repo.gallery", {}).ok, false);
	const read = {
		repo: "app",
		path: "art/a.png",
		commit: "0a".repeat(20),
		part: 0,
	};
	assert.deepEqual(parseCommandBody("repo.read", read), {
		ok: true,
		body: read,
	});
	for (const bad of [
		{ commit: "main" },
		{ commit: "--output=/srv/x" },
		{ part: -1 },
		{ part: 0.5 },
		{ part: "0" },
	])
		assert.equal(
			parseCommandBody("repo.read", { ...read, ...bad }).ok,
			false,
			JSON.stringify(bad),
		);
});

test("DeviceConn: a session.state that comes too late is not taken, only told as missed", async () => {
	const { DeviceConn } = await import("../src/device.ts");
	const { signEnvelope } = await import("../src/envelope.ts");
	const nova = await generateSigningKey();
	const d = new DeviceConn(await generateSigningKey(), [
		{ id: "nova", pub: nova.pub },
	]);
	await d.receive(JSON.stringify(frame({ id: "nova", runnerPub: nova.pub })));
	let taken = 0;
	let missed = 0;
	d.on(() => taken++);
	d.onMissedState(() => missed++);
	const receive = async (type: string, ts: number) =>
		d.receive(
			JSON.stringify({
				t: "evt",
				env: await signEnvelope(
					nova,
					type,
					{ sessionId: "s", session: null },
					{ ts },
				),
			}),
		);
	await receive("session.state", Date.now());
	assert.deepEqual([taken, missed], [1, 0]);
	await receive("session.state", Date.now() - 120_000);
	assert.deepEqual([taken, missed], [1, 1]);
	await receive("session.exit", Date.now() - 120_000);
	assert.deepEqual([taken, missed], [1, 1]);
});

test("DeviceConn hands messages on in the order they came, however long each check takes", async (t) => {
	const { DeviceConn } = await import("../src/device.ts");
	const { signEnvelope } = await import("../src/envelope.ts");
	const nova = await generateSigningKey();
	const d = new DeviceConn(await generateSigningKey(), [
		{ id: "nova", pub: nova.pub },
	]);
	await d.receive(JSON.stringify(frame({ id: "nova", runnerPub: nova.pub })));
	const order: string[] = [];
	d.on((m) => order.push(m.id));
	const raw = async (id: string) =>
		JSON.stringify({
			t: "evt",
			env: await signEnvelope(
				nova,
				"session.state",
				{ sessionId: "s", session: null },
				{ id },
			),
		});
	const [first, second] = [await raw("first"), await raw("second")];
	const verify = crypto.subtle.verify.bind(crypto.subtle);
	let slow = true;
	t.mock.method(
		crypto.subtle,
		"verify",
		async (...a: Parameters<SubtleCrypto["verify"]>) => {
			if (slow) {
				slow = false;
				await new Promise((r) => setTimeout(r, 50));
			}
			return verify(...a);
		},
	);
	const both = [d.receive(first), d.receive(second)];
	// The hub's own frames do not wait: one left over would undo a disconnect.
	void d.receive(JSON.stringify({ ...frame(), runners: [] }));
	assert.deepEqual(d.runners, []);
	await d.receive(JSON.stringify(frame({ id: "nova", runnerPub: nova.pub })));
	await Promise.all(both);
	assert.deepEqual(order, ["first", "second"]);
});
