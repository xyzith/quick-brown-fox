/**
 * FOX-115 (FOX-114 D5, read as FOX-115 D1): a ticket session's claude runs
 * with a lower auto-compact window (env CLAUDE_CODE_AUTO_COMPACT_WINDOW=
 * 200000), new and resumed; planners, plain sessions and a manager's
 * workers do not get it. Compaction is claude's own: the fake claude
 * writes the `system` `compact_boundary` line (and the summary user line)
 * mid-session through `EMIT` lines, and the session goes on. The ticket's
 * status, progress notes and decisions are unchanged; its usage (turns /
 * peakContext, FOX-114) counts across the boundary; the appended system
 * prompt, given on every spawn, says what to re-read after a compaction.
 * Each test its own hub with a NOVA runner whose claude is the fake claude
 * behind `env-dump-claude.mjs` (`fixtures/session-env.ts`).
 */

import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { controlSocket } from "../src/paths.ts";
import { ticketCall, workerCall } from "../src/worker-cli.ts";
import {
	finishDevice,
	finishReady,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
	type FinishWorld as World,
} from "./fixtures/finish-world.ts";
import {
	runningOn,
	sessionIdle,
	sessionInitLine,
	sessionOut,
	worktreeOf,
} from "./fixtures/reassign.ts";
import {
	envDumpClaude,
	FAKE_CLAUDE,
	sessionEnv,
} from "./fixtures/session-env.ts";
import {
	apiUsage,
	assistantLine,
	emitText,
	jsonLines,
	turnsOf,
} from "./fixtures/turns.ts";
import { eventually } from "./fixtures/usage.ts";
import { waitFor } from "./fixtures/util.ts";

const WINDOW = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";

/** claude's auto compaction as it shows on stdout: the boundary, then the summary. */
const COMPACTION = [
	{
		type: "system",
		subtype: "compact_boundary",
		compact_metadata: { trigger: "auto", pre_tokens: 190_003 },
	},
	{
		type: "user",
		isSynthetic: true,
		message: {
			role: "user",
			content: [
				{
					type: "text",
					text: "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary: building the ticket.",
				},
			],
		},
	},
];
/** Before the compaction: the session's peak context. */
const BEFORE = [
	assistantLine("msg_pre1", apiUsage(3, 2000, 120_000, 40)),
	assistantLine("msg_pre2", apiUsage(3, 5000, 185_000, 50)),
];
/** After it: a small context again. */
const AFTER = [
	assistantLine("msg_post1", apiUsage(2, 8000, 20_000, 30)),
	assistantLine("msg_post2", apiUsage(2, 900, 28_000, 20)),
];

let dumps = "";
let savedWindow: string | undefined;

before(async () => {
	// Sessions copy process.env: the window must come from the runner.
	savedWindow = process.env[WINDOW];
	delete process.env[WINDOW];
	await finishSetup("fox-e2e-auto-compact-");
});
afterEach(async () => {
	await finishTeardown();
	if (dumps) await rm(dumps, { recursive: true, force: true });
});
after(() => {
	if (savedWindow !== undefined) process.env[WINDOW] = savedWindow;
});

/** A world with NOVA on the env-dumping fake claude, the device online. */
async function world() {
	const w = await finishWorld();
	dumps = join(w.dir, "env");
	await mkdir(dumps, { mode: 0o700 });
	await finishRunner(w, "nova", {
		claude: envDumpClaude(dumps, process.execPath, [FAKE_CLAUDE]),
	});
	const d = await finishDevice(w);
	await waitFor(() => d.isOnline("nova"), "device sees NOVA");
	return { w, d };
}

type Device = Awaited<ReturnType<typeof finishDevice>>;

/** Sends `text` to session `sid` on NOVA once its last turn is over. */
async function say(w: World, d: Device, sid: string, text: string) {
	await sessionIdle(w, "nova", sid);
	const ack = await d.command(
		"session.send",
		{ sessionId: sid, text },
		undefined,
		"nova",
	);
	assert.equal(ack.ok, true, ack.error ?? "");
}

/**
 * Ends the session's claude after its turn (work left in its worktree, so
 * the worktree stays), then resumes it with `text`.
 */
async function closeAndResume(w: World, d: Device, sid: string, text: string) {
	await writeFile(join(worktreeOf(w, "nova", sid), "wip.txt"), "wip\n");
	await sessionIdle(w, "nova", sid);
	await waitFor(
		async () => (await d.command("session.close", { sessionId: sid })).ok,
		"close after the turn",
	);
	await rm(join(dumps, `${sid}.json`), { force: true });
	await say(w, d, sid, text);
	const env = await sessionEnv(dumps, sid);
	const argv = await waitFor(async () => {
		const i = jsonLines(await sessionOut(w, "nova", sid)) as {
			argv?: string[];
		}[];
		return i.findLast((l) => l.argv?.includes("--resume"))?.argv;
	}, `the resumed init of ${sid}`);
	return { env, argv };
}

/** How many results the session's out.jsonl has. */
const resultsOf = async (w: World, sid: string) =>
	jsonLines(await sessionOut(w, "nova", sid)).filter(
		(l) => (l as { type?: string }).type === "result",
	).length;

/** The ticket's status, progress notes and decisions. */
function stateOf(w: World, id: number) {
	const t = finishTicket(w, id);
	return {
		status: t.status,
		progress: w.tickets
			.events(id)
			.filter((e) => e.kind === "progress")
			.map((e) => e.text),
		decisions: t.decisions.map((x) => ({ id: x.id, what: x.what })),
	};
}

/** The appended system prompt of a claude argv. */
const appended = (argv: string[]) => {
	const i = argv.indexOf("--append-system-prompt");
	assert.ok(i >= 0, `--append-system-prompt in ${argv.join(" ")}`);
	return argv[i + 1];
};

/**
 * The prompt says what to do after a compaction: one line naming it,
 * `ticket show`, git log and the phase document.
 */
function saysWhatToReread(prompt: string) {
	assert.ok(
		prompt
			.split("\n")
			.some(
				(l) =>
					/compaction/i.test(l) &&
					/ticket show/.test(l) &&
					/git log/.test(l) &&
					/phase document/i.test(l),
			),
		`after a compaction the prompt says to re-read ticket show, git log and the current phase document:\n${prompt}`,
	);
}

describe("auto compaction of ticket sessions (FOX-115)", () => {
	test("a ticket session's claude gets CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000, new and resumed; after claude's compact_boundary mid-session the ticket's status, progress notes and decisions are unchanged and further turns run; a planner, a plain session and a manager's worker do not get it [FOX-115 AC1]", {
		timeout: 90_000,
	}, async () => {
		const { w, d } = await world();
		const id = await finishReady(w, "自動壓縮");
		const sid = await runningOn(w, id, "nova");
		const first = await sessionEnv(dumps, sid);
		await sessionIdle(w, "nova", sid);

		// Some state the session wrote before the compaction.
		const token = (await sessionInitLine(w, "nova", sid)).foxEnv
			.FOX_SESSION_TOKEN;
		const sock = controlSocket(w.paths.nova);
		await ticketCall(sock, token, "progress", { text: "RED done" });
		await ticketCall(sock, token, "decision", {
			what: "use the window",
			why: "FOX-114 D5",
			reversible: true,
		});
		const was = stateOf(w, id);
		assert.equal(was.status, "running");
		assert.equal(was.decisions.length, 1, JSON.stringify(was));

		// claude compacts mid-turn and goes on; then two more turns.
		await say(w, d, sid, `${emitText([...BEFORE, ...COMPACTION])}\nbefore`);
		await say(w, d, sid, `${emitText(AFTER)}\nafter`);
		await say(w, d, sid, "and more");
		await waitFor(
			async () => (await resultsOf(w, sid)) >= 4,
			"the turns after the compaction",
		);
		await sessionIdle(w, "nova", sid);
		assert.ok(
			jsonLines(await sessionOut(w, "nova", sid)).some(
				(l) => (l as { subtype?: string }).subtype === "compact_boundary",
			),
			"the compaction is in out.jsonl",
		);
		assert.deepEqual(stateOf(w, id), was, "ticket state kept");
		assert.ok(
			finishTicket(w, id).sessions.includes(sid),
			"the same session still on the ticket",
		);

		// Resumed: a new process, the same window.
		const resumed = await closeAndResume(w, d, sid, "go on");
		await waitFor(
			async () => (await resultsOf(w, sid)) >= 5,
			"the resumed turn",
		);
		assert.deepEqual(stateOf(w, id), was, "ticket state kept on resume");

		// Not the ticket's own session: none of these.
		const create = async (
			args: { prompt: string } & Record<string, unknown>,
		) => {
			const r = await d.command(
				"session.create",
				{ cwd: w.clones.nova, ...args },
				undefined,
				"nova",
			);
			assert.equal(r.ok, true, r.error ?? "");
			return (r.result as { sessionId: string }).sessionId;
		};
		const [plannerId, plainId, mgrId] = await Promise.all([
			create({ prompt: "plan", planner: true }),
			create({ prompt: "hi" }),
			create({ prompt: "manage", manager: true }),
		]);
		const mgrToken = (await sessionInitLine(w, "nova", mgrId)).foxEnv
			.FOX_SESSION_TOKEN;
		const worker = (await workerCall(sock, mgrToken, "create", {
			prompt: "part",
		})) as { sessionId: string };

		assert.equal(first[WINDOW], "200000", "the new ticket session");
		assert.equal(resumed.env[WINDOW], "200000", "the resumed ticket session");
		for (const [what, s] of [
			["the planner", plannerId],
			["the plain session", plainId],
			["the manager", mgrId],
			["the manager's worker", worker.sessionId],
		] as const)
			assert.equal((await sessionEnv(dumps, s))[WINDOW], undefined, what);
	});

	test("the ticket session's appended system prompt, new and resumed, says to re-read ticket show, git log and the current phase document after a compaction; its turns and peakContext count across the compaction (peak from before it) [FOX-115 AC2]", {
		timeout: 90_000,
	}, async () => {
		const { w, d } = await world();
		const id = await finishReady(w, "壓縮後接著做");
		const sid = await runningOn(w, id, "nova");
		const firstArgv = (await sessionInitLine(w, "nova", sid)).argv;

		await say(
			w,
			d,
			sid,
			`${emitText([...BEFORE, ...COMPACTION])}\nbefore\nCOST 0.1`,
		);
		await say(w, d, sid, `${emitText(AFTER)}\nafter\nCOST 0.1`);
		const want = { turns: 4, peakContext: 190_003 };
		await eventually(() => {
			const s = finishTicket(w, id).usage?.nova?.sessions.find(
				(x) => x.session === sid,
			);
			assert.ok(s, "the session's share");
			assert.equal(s.turns, want.turns, JSON.stringify(s));
			assert.equal(s.peakContext, want.peakContext, JSON.stringify(s));
		});
		await sessionIdle(w, "nova", sid);
		assert.deepEqual(
			turnsOf(jsonLines(await sessionOut(w, "nova", sid))),
			want,
			"out.jsonl counts the same",
		);

		const resumed = await closeAndResume(w, d, sid, "go on");
		assert.equal(
			appended(resumed.argv),
			appended(firstArgv),
			"the same prompt on resume",
		);
		saysWhatToReread(appended(firstArgv));
	});
});
