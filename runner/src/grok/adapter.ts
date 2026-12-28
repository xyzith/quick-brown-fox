/**
 * Runs a session on Grok CLI behind the interface of `claude -p` stream-json,
 * so `SessionManager` and the page treat it like any claude session. It is
 * the `ClaudeCommand` of a Grok agent (`openGrok` in `agent.ts`).
 *
 * Grok's headless mode takes one prompt per process, so this process stays for
 * the session and runs `grok -p` once per message, the first with `-s <id>`,
 * the rest with `-r <id>`. A turn is over only when that process has ended:
 * while a subagent works, Grok already writes `end_turn` messages. Like
 * claude it survives a runner restart: once stdin ends it finishes what it
 * has and exits.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { readJson, writePrivate } from "../store.ts";
import {
	addUsage,
	answerText,
	askInput,
	isObj,
	LineMapper,
	type Obj,
	parseAdapterArgs,
	quotaRetryAt,
	type UsageTotal,
} from "./events.ts";
import { failureReason } from "./log.ts";
import { readGrok } from "./run.ts";

const args = parseAdapterArgs(process.argv.slice(2));
const { session } = args;
const home = process.env.GROK_HOME;
if (!home) throw new Error("grok adapter: GROK_HOME is not set");

/** Grok ends a run after 10 min of waiting for its subagents; a day is "never". */
const BACKGROUND_WAIT_S = 86_400;
/** An interrupted Grok gets this long to save its session before SIGKILL. */
const KILL_AFTER_MS = 15_000;

/** Writes a line, with the time it happened: Grok's own lines have none (FOX-219). */
const out = (o: Obj) =>
	process.stdout.write(
		`${JSON.stringify({ ...o, session_id: session, timestamp: new Date().toISOString() })}\n`,
	);

// ---- questions: the ask hook connects here ----

const tmp = mkdtempSync(join(tmpdir(), "fox-grok-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const socket = join(tmp, "ask");
let closed = false;
/** Questions waiting for the owner, by request_id: gives the hook its answer. */
const asks = new Map<string, (reason: string) => void>();
const NOBODY =
	"Nobody can answer right now. End your turn with the question as text; the user will answer in the next message.";

createServer({ allowHalfOpen: true }, (c) => {
	let call = "";
	c.setEncoding("utf8")
		.on("error", () => {})
		.on("data", (s) => {
			call += s;
		})
		.on("end", () => ask(JSON.parse(call) as Obj, c));
})
	.listen(socket)
	.unref();

function ask(call: Obj, c: Socket) {
	if (closed) {
		c.end(NOBODY);
		return;
	}
	const id = randomUUID();
	asks.set(id, (reason) => {
		asks.delete(id);
		c.end(reason);
	});
	out({
		type: "control_request",
		request_id: id,
		request: {
			subtype: "can_use_tool",
			tool_name: "AskUserQuestion",
			input: askInput(call.tool_input),
			tool_use_id: call.tool_use_id,
		},
	});
}

function dropAsks(reason: string) {
	for (const [id, answer] of [...asks]) {
		out({ type: "control_cancel_request", request_id: id });
		answer(reason);
	}
}

// ---- what the session has used, across runs and adapter processes ----

const ownDir = join(home, "fox");
mkdirSync(ownDir, { recursive: true, mode: 0o700 });
const usageFile = join(ownDir, `usage-${session}.json`);
let usage = (await readJson<UsageTotal>(usageFile)) ?? {
	costUsd: 0,
	models: {},
};

/** A result line, with the session's totals in place of the run's. */
async function result(line: Obj) {
	usage = addUsage(usage, line);
	await writePrivate(usageFile, JSON.stringify(usage));
	out({ ...line, total_cost_usd: usage.costUsd, modelUsage: usage.models });
}

// ---- one message, one run ----

/** Whether Grok has this session: `-s` refuses a used id, `-r` an unknown one. */
function known(): boolean {
	const dir = join(home as string, "sessions");
	return (
		existsSync(dir) &&
		readdirSync(dir).some((cwd) =>
			existsSync(join(dir, cwd, session, "chat_history.jsonl")),
		)
	);
}

/** The prompt of a user line; its images become files Grok can read. */
function promptOf(line: Obj): string {
	const content = isObj(line.message) ? line.message.content : undefined;
	if (!Array.isArray(content)) return String(content ?? "");
	return content
		.filter(isObj)
		.map((b) => {
			if (b.type !== "image") return String(b.text ?? "");
			const source = b.source as { media_type: string; data: string };
			const dir = join(ownDir, "images", session);
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const file = join(
				dir,
				`${randomUUID()}.${source.media_type.replace("image/", "")}`,
			);
			writeFileSync(file, Buffer.from(source.data, "base64"), { mode: 0o600 });
			return `[Image attached by the user, read it with read_file: ${file}]`;
		})
		.join("\n\n");
}

const say = (message: string) =>
	out({
		type: "assistant",
		message: {
			id: randomUUID(),
			role: "assistant",
			model: "<synthetic>",
			content: [{ type: "text", text: message }],
		},
		parent_tool_use_id: null,
	});

/** Tells the account's quota as claude does; Grok only says when it is used up. */
const limit = (status: "allowed" | "rejected", resetsAt: number) =>
	out({
		type: "rate_limit_event",
		rate_limit_info: {
			status,
			resetsAt: Math.ceil(resetsAt / 1000),
			rateLimitType: "grok",
		},
	});

/** Says why the turn failed; a used-up quota also as claude's rejected limit. */
function explain(error: string, since: number) {
	const reason = failureReason(home as string, session, error, since);
	const now = Date.now();
	const at = quotaRetryAt(reason, now);
	if (at === undefined) {
		say(`Error: ${reason}`);
		return;
	}
	limit("rejected", at);
	say(
		`Quota used up, retry at ${new Date(at).toLocaleString("sv")}: ${reason}`,
	);
}

/** The run in flight. */
let current: { child: ChildProcess; interrupted: boolean } | undefined;

function interrupt() {
	const run = current;
	if (!run || run.interrupted) return;
	run.interrupted = true;
	run.child.kill("SIGTERM");
	setTimeout(() => run.child.kill("SIGKILL"), KILL_AFTER_MS).unref();
	dropAsks("The user stopped this turn.");
}

async function turn(line: Obj): Promise<void> {
	const since = Date.now();
	const promptFile = join(tmp, "prompt");
	writeFileSync(promptFile, promptOf(line), { mode: 0o600 });
	const child = spawn(
		args.grok,
		[
			"--prompt-file",
			promptFile,
			...[known() ? "-r" : "-s", session],
			...["--output-format", "streaming-messages-json"],
			...["--background-wait-timeout", String(BACKGROUND_WAIT_S)],
			"--always-approve",
			"--no-auto-update",
			...(args.rules.length ? ["--rules", args.rules.join("\n\n")] : []),
			...(args.disallowed.length
				? ["--disallowed-tools", args.disallowed.join(",")]
				: []),
			...args.deny.flatMap((d) => ["--deny", d]),
		],
		{
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, FOX_GROK_ASK: socket },
		},
	);
	const run = { child, interrupted: false };
	current = run;
	child.stderr.on("data", (b: Buffer) => process.stderr.write(b));
	const mapper = new LineMapper(randomUUID(), readFileSync);
	let last: Obj | undefined;
	const { how, stderr } = await readGrok(child, (o) => {
		if (o.type === "result") last = o;
		else out(mapper.map(o));
	});
	current = undefined;
	dropAsks(NOBODY);
	const failed: Obj = {
		type: "result",
		subtype: "error_during_execution",
		is_error: true,
		duration_ms: Date.now() - since,
	};
	if (run.interrupted) {
		out({
			type: "user",
			message: {
				role: "user",
				content: [{ type: "text", text: "[Request interrupted by user]" }],
			},
		});
		await result({
			...failed,
			total_cost_usd: last?.total_cost_usd,
			modelUsage: last?.modelUsage,
		});
		return;
	}
	if (last?.is_error === true || !last) {
		const errors = Array.isArray(last?.errors) ? last.errors.join("\n") : "";
		explain(errors || (last ? "" : stderr) || how, since);
	} else limit("allowed", Date.now()); // it works (again): reopens a shut gate
	await result(last ?? failed);
}

// ---- claude's stdin ----

const queue: Obj[] = [];
let wake = () => {};

function lifecycle(line: Obj, state: string) {
	if (typeof line.uuid === "string")
		out({ type: "command_lifecycle", command_uuid: line.uuid, state });
}

function control(o: Obj) {
	const request = isObj(o.request) ? o.request : {};
	const reply = (response: Obj) =>
		out({
			type: "control_response",
			response: { subtype: "success", request_id: o.request_id, response },
		});
	if (request.subtype === "interrupt") {
		reply({ still_queued: queue.map((m) => m.uuid).filter(Boolean) });
		interrupt();
	} else if (request.subtype === "cancel_async_message") {
		const i = queue.findIndex((m) => m.uuid === request.message_uuid);
		const [taken] = i < 0 ? [] : queue.splice(i, 1);
		if (taken) lifecycle(taken, "cancelled");
		reply({ cancelled: taken !== undefined });
	} else
		out({
			type: "control_response",
			response: {
				subtype: "error",
				request_id: o.request_id,
				error: `Grok sessions do not support ${request.subtype}`,
			},
		});
}

createInterface({ input: process.stdin })
	.on("line", (raw) => {
		const o = JSON.parse(raw) as Obj;
		if (o.type === "user") {
			queue.push(o);
			lifecycle(o, "queued");
			wake();
		} else if (o.type === "control_request") control(o);
		else if (o.type === "control_response" && isObj(o.response))
			asks.get(String(o.response.request_id))?.(
				answerText(o.response.response),
			);
	})
	.on("close", () => {
		closed = true;
		dropAsks(NOBODY);
		wake();
	});

while (true) {
	const line = queue.shift();
	if (line) {
		lifecycle(line, "started");
		out({ ...line, isReplay: true });
		await turn(line);
		lifecycle(line, "completed");
	} else if (closed) break;
	else
		await new Promise<void>((done) => {
			wake = done;
		});
}
process.exit(0);
