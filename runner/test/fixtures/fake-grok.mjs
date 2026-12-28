#!/usr/bin/env node
/**
 * A stand-in for the Grok CLI (FOX-175), modelled on what version 1.0.116 was
 * seen to do: one process per message, streaming-messages-json on stdout,
 * exactly one `result` at the very end, then exit. Its state is only under
 * $GROK_HOME, and without GROK_HOME it fails (a test then notices a runner
 * that would use the machine's own ~/.grok).
 *
 * What to do comes from the prompt: the first line starting with a command,
 * else the reply is `echo: <prompt>`.
 *
 *   RECALL                     replies `earlier: <the session's earlier prompts, " | " between>`
 *   PROJECT                    replies `project says: <AGENTS.md of the cwd>`, `nothing` in a folder it does not trust
 *   RUN <command>              runs it with run_terminal_command, replies `ran: <output>`
 *   WRITE <path> <text>        the write tool; replies `wrote <path>` / `write failed: <why>`
 *   EDIT <path> <old> <new>    search_replace of one word; `edited <path>` / `edit failed: <why>`
 *   ASK                        ask_user_question "Which color?" (Red, Blue); replies `told: <tool result>`
 *   IMAGE                      image_gen of a 64x48 JPEG; replies `here is your picture`
 *   SUBAGENT <ms>              says `pending: …` (end_turn), waits, then replies `subagent says: 42`
 *   USAGE <in> <cacheWrite> <cacheRead> <out>   a turn with these tokens; replies `used`
 *   FAIL <text>                error result with this text (\n = a new line), exit 1
 *   HIDDENQUOTA <iso>          the 429 is only in $GROK_HOME/logs/unified.jsonl; retry_deadline error
 *
 *   ART <json>                 an art ticket's session (FOX-176), this message and every later one: art-script.mjs
 *
 * A run with `--tools` naming the image tools is `ticket draw`'s (FOX-217): it
 * calls the one its prompt names with the JSON below it, and appends
 * `{tool, prompt, images}` (the images' bytes in base64) to
 * $GROK_HOME/fake-draws.jsonl. With DRAWQUOTA <iso> in the
 * picture's prompt the quota is used up; with REWORD it calls
 * the tool with another prompt, as a model may.
 *
 * `login --device-auth` waits for $GROK_HOME/fake-approve.json, the owner's
 * approval: `{user_id?, email?}` go into auth.json as they are.
 * Every message run appends `{argv, cwd, prompt}` to $GROK_HOME/fake-runs.jsonl.
 *
 * `agent --no-leader stdio` speaks ACP (FOX-230): newline-delimited JSON-RPC
 * until stdin ends. Every message it gets is appended to
 * $GROK_HOME/fake-acp.jsonl. After `initialize`, `_x.ai/billing` answers by
 * $GROK_HOME/fake-billing.json, read at each call (written with `grokBilling`,
 * fixtures/grok-usage.ts): `{percent, start, end, tier}` a week's use;
 * `{rejected: true}` the login is refused and auth.json emptied; no file: a
 * CLI without that method (-32601), as for every other method.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { artTurn } from "./art-script.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Like the real CLI's own errors: stderr only, exit 1 (2: bad usage). */
const die = (text, code = 1) => {
	process.stderr.write(`Error: ${text}\n`);
	process.exit(code);
};

const argv = process.argv.slice(2);
const HOME = process.env.GROK_HOME;
if (!HOME) die("fake grok: GROK_HOME is not set");
mkdirSync(HOME, { recursive: true });
const AUTH = join(HOME, "auth.json");

if (argv[0] === "login") await login(argv.slice(1));
if (argv[0] === "agent") await acp(argv.slice(1));

async function acp(rest) {
	if (rest.join(" ") !== "--no-leader stdio")
		die(`fake grok agent takes only --no-leader stdio, got ${rest.join(" ")}`, 2);
	let ready = false;
	const answer = (method) => {
		if (method === "initialize") {
			ready = true;
			return { result: { protocolVersion: 1, agentCapabilities: {} } };
		}
		const file = join(HOME, "fake-billing.json");
		if (method !== "_x.ai/billing" || !existsSync(file))
			return { error: { code: -32601, message: "Method not found" } };
		if (!ready) return { error: { code: -32600, message: "Not initialized" } };
		const b = JSON.parse(readFileSync(file, "utf8"));
		if (b.rejected) writeFileSync(AUTH, "{}", { mode: 0o600 });
		if (b.rejected || !existsSync(AUTH))
			return { error: { code: -32000, message: "Authentication required" } };
		return {
			result: {
				config: {
					creditUsagePercent: b.percent,
					currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: b.start, end: b.end },
				},
				subscription_tier: b.tier,
			},
		};
	};
	for await (const line of createInterface({ input: process.stdin })) {
		if (!line.trim()) continue;
		const m = JSON.parse(line);
		appendFileSync(join(HOME, "fake-acp.jsonl"), `${JSON.stringify(m)}\n`);
		// A notification gets no answer.
		if (m.id === undefined) continue;
		process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: m.id, ...answer(m.method) })}\n`);
	}
	process.exit(0);
}

async function login(rest) {
	if (rest.length !== 1 || rest[0] !== "--device-auth")
		die(`fake grok login takes only --device-auth, got ${rest.join(" ")}`, 2);
	const code = "ABCD-EFGH";
	process.stderr.write(`
To sign in, open this URL in your browser:

  https://accounts.x.ai/oauth2/device?user_code=${code}

  (Could not open browser automatically — open the URL above manually.)

Confirm this code in your browser:

  ${code}

\x1b[90mOnly continue with a code you requested. Don't share it with anyone.\x1b[0m

Waiting for authorization...
`);
	const approval = join(HOME, "fake-approve.json");
	while (!existsSync(approval)) await sleep(50);
	const who = JSON.parse(readFileSync(approval, "utf8"));
	rmSync(approval);
	writeFileSync(
		AUTH,
		JSON.stringify({
			"https://auth.x.ai::fake-client": {
				...who,
				refresh_token: "fake-refresh",
				expires_at: new Date(Date.now() + 6 * 3_600_000).toISOString(),
			},
		}),
		{ mode: 0o600 },
	);
	process.exit(0);
}

// ---- a message run ----

const VALUE_FLAGS = {
	"--prompt-file": "promptFile",
	"--output-format": "format",
	"-s": "session",
	"-r": "resume",
	"--rules": "rules",
	"--disallowed-tools": "disallowed",
	"--background-wait-timeout": "backgroundWait",
	"--deny": "deny",
	"--tools": "tools",
	"--max-turns": "maxTurns",
};
const SWITCHES = ["--always-approve", "--no-auto-update", "--no-subagents"];
const opt = {};
for (let i = 0; i < argv.length; i++) {
	const flag = argv[i];
	if (SWITCHES.includes(flag)) continue;
	const key = VALUE_FLAGS[flag];
	if (!key) die(`unexpected argument '${flag}' found`, 2);
	const value = argv[++i];
	if (value === undefined) die(`a value is required for '${flag}'`, 2);
	// These may be given several times; their lists join.
	opt[key] =
		["disallowed", "deny"].includes(key) && opt[key]
			? `${opt[key]},${value}`
			: value;
}
if (opt.format !== "streaming-messages-json")
	die(`fake grok only knows --output-format streaming-messages-json, got ${opt.format}`, 2);
if (opt.resume !== undefined && opt.session !== undefined)
	die("--session-id with --resume requires --fork-session", 2);

const prompt = opt.promptFile && readFileSync(opt.promptFile, "utf8");
if (!prompt?.trim()) die("no prompt given (stdin is not read)", 2);

const cwd = process.cwd();
const SESSIONS = join(HOME, "sessions");
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const id = opt.resume ?? opt.session ?? randomUUID();
if (!UUID.test(id)) die(`invalid session id: ${id}`);
/** The session's dir, under whatever cwd it was started in. */
const known = existsSync(SESSIONS)
	? readdirSync(SESSIONS)
			.map((d) => join(SESSIONS, d, id))
			.find((d) => existsSync(join(d, "chat_history.jsonl")))
	: undefined;
if (opt.resume !== undefined && !known) die(`Session not found: ${id}`);
if (opt.resume === undefined && known) die(`Session ID ${id} is already in use`);
const dir = known ?? join(SESSIONS, encodeURIComponent(cwd), id);
const historyFile = join(dir, "chat_history.jsonl");
mkdirSync(dir, { recursive: true });
const earlier = known
	? readFileSync(historyFile, "utf8").trim().split("\n").map((l) => JSON.parse(l))
	: [];
appendFileSync(historyFile, `${JSON.stringify(prompt)}\n`);
appendFileSync(
	join(HOME, "fake-runs.jsonl"),
	`${JSON.stringify({ argv, cwd, prompt })}\n`,
);

const list = (s) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const denied = list(opt.disallowed);
const TOOLS = [
	..."run_terminal_command read_file search_replace list_dir grep".split(" "),
	..."get_command_or_subagent_output spawn_subagent ask_user_question".split(" "),
	..."web_search web_fetch image_gen image_edit write".split(" "),
].filter(
	(t) => !denied.includes(t) && (!opt.tools || list(opt.tools).includes(t)),
);

const started = performance.now();
const model = "grok-fake";
const out = (o) =>
	process.stdout.write(
		`${JSON.stringify({ ...o, session_id: id, uuid: randomUUID() })}\n`,
	);
let usage = { input: 10, cacheWrite: 0, cacheRead: 0, output: 5 };
let cost = 0;
const usageLine = (u) => ({
	input_tokens: u.input,
	output_tokens: u.output,
	cache_read_input_tokens: u.cacheRead,
	cache_creation_input_tokens: u.cacheWrite,
});
let messages = 0;
const assistant = (content, stop) =>
	out({
		type: "assistant",
		message: {
			id: `msg_${++messages}`,
			type: "message",
			role: "assistant",
			model,
			content,
			stop_reason: stop,
			stop_sequence: null,
			usage: usageLine(usage),
		},
		parent_tool_use_id: null,
	});
let last = "";
/** A text message; `end_turn` as the real CLI says, also before the end. */
const say = (text) => {
	last = text;
	assistant([{ type: "text", text }], "end_turn");
};
/**
 * One tool call: the tool_use, then what `run` returns (`{text, error?}`) as
 * the tool_result. A tool taken away by --disallowed-tools / --tools fails.
 */
async function tool(name, input, run) {
	const callId = `call-${randomUUID()}-0`;
	assistant(
		[
			{ type: "thinking", thinking: `I will use ${name}.`, signature: "" },
			{ type: "tool_use", id: callId, name, input },
		],
		"tool_use",
	);
	const r = TOOLS.includes(name)
		? await run(callId)
		: { text: `Tool not found: ${name}`, error: true };
	out({
		type: "user",
		message: {
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: callId,
					content: r.text,
					is_error: r.error === true,
				},
			],
		},
		parent_tool_use_id: null,
	});
	return r;
}
/** The one result line, then the exit. */
function finish(error) {
	const none = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
	const u = error === undefined ? usage : none;
	const line = JSON.stringify({
		type: "result",
		subtype: error === undefined ? "success" : "error_during_execution",
		is_error: error !== undefined,
		duration_ms: Math.round(performance.now() - started),
		duration_api_ms: 0,
		num_turns: error === undefined ? messages : 0,
		...(error === undefined && { result: last }),
		stop_reason: error === undefined ? "end_turn" : null,
		total_cost_usd: error === undefined ? cost : 0,
		usage: { ...usageLine(u), server_tool_use: { web_search_requests: 0 } },
		modelUsage:
			error === undefined
				? {
						[`${model}-build`]: {
							inputTokens: u.input,
							outputTokens: u.output,
							cacheReadInputTokens: u.cacheRead,
							cacheCreationInputTokens: u.cacheWrite,
							webSearchRequests: 0,
							costUSD: cost,
						},
					}
				: {},
		...(error !== undefined && { errors: [error] }),
		session_id: id,
		uuid: randomUUID(),
	});
	if (error !== undefined) process.stderr.write(`Error: ${error}\n`);
	process.stdout.write(`${line}\n`, () => process.exit(error === undefined ? 0 : 1));
}

/** Runs a shell command in the session's cwd with this process's env. */
const shell = (command, input = "", timeoutMs = 0) =>
	new Promise((done) => {
		const p = spawn("bash", ["-c", command], { cwd, stdio: "pipe" });
		let stdout = "";
		let all = "";
		let timedOut = false;
		const timer =
			timeoutMs > 0 &&
			setTimeout(() => {
				timedOut = true;
				p.kill("SIGKILL");
			}, timeoutMs);
		p.stdout.on("data", (b) => {
			stdout += b;
			all += b;
		});
		p.stderr.on("data", (b) => {
			all += b;
		});
		p.stdin.on("error", () => {});
		p.stdin.end(input);
		p.on("close", (code) => {
			clearTimeout(timer);
			done({ code, stdout, all, timedOut });
		});
	});

/** The first PreToolUse hook's decision on a call, as headless mode asks it. */
async function preToolUse(name, input, callId) {
	const hooksDir = join(HOME, "hooks");
	const files = existsSync(hooksDir)
		? readdirSync(hooksDir).filter((f) => f.endsWith(".json"))
		: [];
	const now = new Date().toISOString();
	const transcript = join(dir, "updates.jsonl");
	for (const f of files) {
		const conf = JSON.parse(readFileSync(join(hooksDir, f), "utf8"));
		for (const group of conf.hooks?.PreToolUse ?? []) {
			if (group.matcher && !new RegExp(`^(?:${group.matcher})$`).test(name)) continue;
			for (const h of group.hooks ?? []) {
				if (h.type !== "command") continue;
				const stdin = {
					hookEventName: "pre_tool_use",
					sessionId: id,
					cwd,
					workspaceRoot: cwd,
					timestamp: now,
					transcriptPath: transcript,
					permissionMode: "bypassPermissions",
					toolName: name,
					toolUseId: callId,
					toolInput: input,
					toolInputTruncated: false,
					hook_event_name: "PreToolUse",
					session_id: id,
					transcript_path: transcript,
					permission_mode: "bypassPermissions",
					tool_name: name,
					tool_input: input,
					tool_use_id: callId,
				};
				const r = await shell(h.command, JSON.stringify(stdin), (h.timeout ?? 5) * 1000);
				// A hook that fails, times out or says nothing lets the call through.
				if (r.timedOut || !r.stdout.trim()) continue;
				let d;
				try {
					d = JSON.parse(r.stdout);
				} catch {
					continue;
				}
				if (d.decision === "deny") return d;
			}
		}
	}
	return undefined;
}

// A 64x48 red JPEG, padded by comment segments to a real picture's size.
const JPEG = Buffer.from(
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABsSFBcUERsXFhceHBsgKEIrKCUlKFE6PTBCYFVlZF9VXVtqeJmBanGQc1tdhbWGkJ6jq62rZ4C8ybqmx5moq6T/2wBDARweHigjKE4rK06kbl1upKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKT/wAARCAAwAEADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAQF/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AjATtcAAAAAAAAAAAAAAAAAAAAAB//9k=",
	"base64",
);
const pad = (n) => Buffer.concat([Buffer.from([0xff, 0xfe, n >> 8, n & 0xff]), Buffer.alloc(n - 2, 0x20)]);
const picture = Buffer.concat([JPEG.subarray(0, 2), pad(60_000), pad(16_000), JPEG.subarray(2)]);

out({
	type: "system",
	subtype: "init",
	apiKeySource: "oauth",
	model,
	cwd,
	permissionMode: "bypassPermissions",
	tools: TOOLS,
	slash_commands: ["compact"],
	mcp_servers: [],
	skills: [],
});

const COMMAND =
	/^(RECALL|PROJECT|RUN|WRITE|EDIT|ASK|IMAGE|SUBAGENT|USAGE|FAIL|HIDDENQUOTA)(?: (.*))?$/m;
const [, command, arg = ""] = COMMAND.exec(prompt) ?? [];
const words = arg.split(" ");
/** "Internal error: {…}" as the real CLI prints it. */
const internal = (o) => `Internal error: ${JSON.stringify(o, null, 2)}`;

const signedIn = existsSync(AUTH);
const drawing = list(opt.tools).some((t) => t.startsWith("image_"));
const art = signedIn && !drawing ? artTurn(id, prompt, cwd) : undefined;

/** An image tool's result: the picture it saved in the session's folder. */
function savePicture(type, filename) {
	const path = join(dir, "images", filename);
	mkdirSync(join(dir, "images"), { recursive: true });
	writeFileSync(path, picture);
	return {
		text: JSON.stringify({ type, path, filename, session_folder: "images" }),
	};
}

/** `ticket draw`'s run. */
async function draw() {
	const name = /\bimage_(gen|edit)\b/.exec(prompt)[0];
	const input = JSON.parse(prompt.slice(prompt.indexOf("\n\n{") + 2));
	const until = /DRAWQUOTA (\S+)/.exec(input.prompt)?.[1];
	if (until)
		return finish(`usage_limit_reached: You have hit your usage limit. Resets at ${until}`);
	if (input.prompt.includes("REWORD")) input.prompt = "Something nicer";
	await tool(name, input, () => {
		const images = (input.image ?? []).map((f) => readFileSync(f, "base64"));
		appendFileSync(
			join(HOME, "fake-draws.jsonl"),
			`${JSON.stringify({ tool: name, prompt: input.prompt, images })}\n`,
		);
		return savePicture(name === "image_gen" ? "ImageGen" : "ImageEdit", "1.jpg");
	});
	say("done");
	finish();
}

if (!signedIn) finish("Not signed in. Run `grok login` to authenticate.");
else if (drawing) await draw();
else if (art) {
	if (art.say) say(art.say);
	finish(art.quota && `usage_limit_reached: You have hit your usage limit. Resets at ${art.quota}`);
} else
	switch (command) {
		case "RECALL":
			say(`earlier: ${earlier.join(" | ")}`);
			finish();
			break;
		case "PROJECT": {
			const rules = join(cwd, "AGENTS.md");
			const read = process.env.GROK_FOLDER_TRUST === "0" && existsSync(rules);
			say(`project says: ${read ? readFileSync(rules, "utf8") : "nothing"}`);
			finish();
			break;
		}
		case "RUN": {
			const r = await tool("run_terminal_command", { command: arg, description: "Run it" }, async () => {
				const { code, all } = await shell(arg);
				return {
					all,
					text: JSON.stringify({
						type: "Bash",
						output: [...Buffer.from(all)],
						output_for_prompt: `exit: ${code}\n${all}`,
						exit_code: code,
						command: arg,
						truncated: false,
						timed_out: false,
						current_dir: cwd,
					}),
				};
			});
			say(`ran: ${(r.all ?? r.text).trim()}`);
			finish();
			break;
		}
		case "WRITE": {
			const [path, ...rest] = words;
			const input = { file_path: path, content: `${rest.join(" ")}\n` };
			const r = await tool("write", input, async () => {
				writeFileSync(resolve(cwd, path), input.content);
				return { text: JSON.stringify({ type: "Write", path: resolve(cwd, path) }) };
			});
			say(r.error ? `write failed: ${r.text}` : `wrote ${path}`);
			finish();
			break;
		}
		case "EDIT": {
			const [path, old_string, new_string] = words;
			const input = { file_path: path, old_string, new_string };
			const r = await tool("search_replace", input, async () => {
				const file = resolve(cwd, path);
				const text = readFileSync(file, "utf8");
				if (!text.includes(old_string)) return { text: "old_string not found", error: true };
				writeFileSync(file, text.replace(old_string, () => new_string));
				return { text: JSON.stringify({ type: "SearchReplace", path: file }) };
			});
			say(r.error ? `edit failed: ${r.text}` : `edited ${path}`);
			finish();
			break;
		}
		case "ASK": {
			const input = {
				questions: [
					{
						question: "Which color?",
						options: [
							{ label: "Red", description: "Like a rose" },
							{ label: "Blue", description: "Like the sea" },
						],
					},
				],
			};
			const r = await tool("ask_user_question", input, async (callId) => {
				const d = await preToolUse("ask_user_question", input, callId);
				return d
					? { text: `Hook denied: ${d.reason ?? ""}`, error: true }
					: {
							text: JSON.stringify({
								type: "AskUserQuestion",
								UserAnswered: {
									message:
										"No user is available to answer questions in this non-interactive session. Continue with your best judgment; do not wait for clarification.",
								},
							}),
						};
			});
			say(`told: ${r.text}`);
			finish();
			break;
		}
		case "IMAGE":
			await tool("image_gen", { prompt: "a red picture" }, () => savePicture("ImageGen", "red.jpg"));
			say("here is your picture");
			finish();
			break;
		case "SUBAGENT": {
			await tool("spawn_subagent", { prompt: "think", description: "Think" }, async () => ({
				text: JSON.stringify({
					type: "Text",
					text: `Subagent started in background.\nsubagent_id: ${randomUUID()}`,
				}),
			}));
			say("pending: waiting for the subagent");
			await sleep(Number(arg));
			say("subagent says: 42");
			finish();
			break;
		}
		case "USAGE": {
			const [input, cacheWrite, cacheRead, output] = words.map(Number);
			usage = { input, cacheWrite, cacheRead, output };
			cost = 0.25;
			say("used");
			finish();
			break;
		}
		case "FAIL":
			finish(arg.replaceAll("\\n", "\n"));
			break;
		case "HIDDENQUOTA":
			mkdirSync(join(HOME, "logs"), { recursive: true });
			appendFileSync(
				join(HOME, "logs", "unified.jsonl"),
				`${JSON.stringify({
					ts: new Date().toISOString(),
					src: "shell",
					pid: process.pid,
					ver: "1.0.116",
					lvl: "warn",
					sid: id,
					msg: "shell.turn.inference_retry",
					ctx: {
						attempt: 1,
						max_retries: 2,
						kind: "rate_limited",
						reason: `API error (status 429 Too Many Requests): rate_limit_error: You have hit your weekly usage limit. Resets at ${arg}`,
					},
				})}\n`,
			);
			finish(
				internal({
					message: "The model did not answer within 300s, the headless retry deadline.",
					error_kind: "retry_deadline",
				}),
			);
			break;
		default:
			say(`echo: ${prompt}`);
			finish();
	}
