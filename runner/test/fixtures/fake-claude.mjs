// Speaks just enough of claude's stream-json protocol for tests:
// one init line (resumed: true under --resume), then per user message
// (replayed if asked) an assistant echo and a result.
//   "BIG <n>"  makes an assistant line of n bytes.
//   "ASK"      calls AskUserQuestion through a can_use_tool control_request
//              (needs --permission-prompt-tool stdio) and waits for the
//              control_response; the result text is the answer or "denied".
//   "BASH <cmd>" asks permission for a Bash call the same way; the result
//              text is "ran" or "denied: <message>".
//   "EDIT <json>" really edits a file (FOX-254): json = {name, input}, name
//              Edit, Write or NotebookEdit with that tool's own input. Like
//              the real CLI (2.1.358) it first asks through can_use_tool,
//              also under bypassPermissions, when --settings (a JSON string)
//              has a PreToolUse hook that answers "ask" for the tool.
//              Allowed: the file is written (updatedInput if given);
//              denied: it is not.
//              The result text is "edited <file name>" or
//              "not edited <file name>: <why>".
//   "SH <base64>" (a line of its own, anywhere in the message) really runs
//              that bash script in the cwd with this process's env; the
//              tool_result and the result text are "SH <exit code>\n<output>"
//              (stdout and stderr). An interrupt kills the script.
//   "TOOL <text>" first runs a Bash tool call with <text> as both its
//              command and its output (a tool_use, then its tool_result).
//   "TOOLJSON <json>" runs any tool call: json = {name, input, result,
//              isError?, toolUseResult?, delayMs?}; the tool_result line
//              (after delayMs, default at once) carries
//              toolUseResult as its top-level tool_use_result, like the CLI.
//   "SLEEP <ms>" (a line of its own) waits that long before replying (a turn in flight).
//   "TOOLS <n> <ms>", "SUBAGENT <ms>", "BGTASKS <n> <ms>": tool calls in flight,
//              a subagent, background tasks (see below).
//   a line "COST <usd>" makes the turn cost that much (default 0.001).
//   a line "USAGE <input> <cacheWrite> <cacheRead> <output>" makes the
//              turn use those tokens (default 10 100 900 20); results carry
//              them in modelUsage, cumulative per session like the cost.
//   lines "EMIT <base64>": each decodes to one JSON object, written as a
//              stdout line verbatim (plus session_id) right after the turn's
//              start, before the rest of the turn; base64 so the owner's
//              own bubble does not show their text. The lines are taken out
//              of the message, so the echo is of the other lines only.
//   lines "AFTER <base64>": the same, but ~300ms after the turn's result
//              claude starts a turn by itself (init), writes these lines,
//              then an assistant "self turn done" and a result.
//   lines "AT <ms> <base64>": the JSON line is written ms after the turn's
//              start while the rest of the turn runs (dropped if it is over).
//   a line "ENDINGS <base64>": a JSON array saying how this turn and the
//              ones after it end, one entry per turn: null = normally, an
//              object = that object's fields as the turn's result line (no
//              reply), "exit" = the process dies without a result. Kept over
//              --resume; a new ENDINGS line replaces what is left. Taken out
//              of the message like EMIT.
// Lines carry their time like the real CLI's (FOX-219): user and assistant
// lines an ISO `timestamp`; result, tool_progress, command_lifecycle,
// rate_limit_event and system lines an ISO `written_at`, but not
// system/thinking_tokens nor control_*. EMIT and AFTER lines get none: they
// carry only what the test gave them. A time already there is kept.
// On the message's last line (so a ticket brief can end with one):
//   "RATE <five> <seven> [secs [secs7]]"  a rate_limit_event, allowed, with
//              these utilizations; five_hour resets in secs, seven_day in
//              secs7 (default secs; without secs: an hour and a week).
//   "REJECT <secs> [EXIT]"  a rejected rate_limit_event (five_hour resets in
//              secs), then an error result like a refused turn, or with
//              EXIT the process dies without a result.
//   "LAG <ms> <text>"  takes the message off the queue at once but writes
//              its command_lifecycle "started" and replay only after ms (a
//              read the page has not heard of yet); then goes on with <text>.
//   "ART <json>" (a line of its own) makes it an art ticket's session (FOX-176)
//              for this message and every later one: art-script.mjs.
// A user line's image blocks (FOX-15) are named in the echo:
// "echo: <text> [圖：image/png 68B]".
// Like the real CLI (2.1.332), stdin is read during a turn: user lines queue
// (command_lifecycle "queued" for a line with a uuid) and run one turn each;
// control_request "cancel_async_message" takes a still-queued one out
// ({cancelled: true}, else false); "interrupt" ends the turn in flight
// (a waiting question gets a control_cancel_request) with the
// "[Request interrupted by user…]" line and an error_during_execution
// result, and answers {still_queued}.
// A control_request "initialize" (the runner's slash command probe) gets
// the built-in commands plus one per .claude/commands/<name>.md in the cwd;
// a file .fake-slash-hang in the cwd makes it never answer, .fake-slash-fail
// makes it exit instead.
// The runner's quota probe (FOX-43: argv has --no-session-persistence)
// appends {pid, argv} to .fake-probe-log in its cwd, and its message is
// replaced by the text of .fake-probe there, if any ("DIE" exits at once).
// Like the real CLI, total_cost_usd is cumulative for the session id and
// carries on under --resume (kept in a file under the OS tmp dir).
import { execFileSync, spawn } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { artTurn } from "./art-script.mjs";
import { png } from "./png.mjs";

// Own options, given through the runner's `prefixArgs` and hidden from the
// argv the tests see (FOX-316):
//   --fake-sh <base64>  every turn of a session without an "SH" line runs
//                       this script as one would (a session whose messages
//                       the test cannot write)
//   --fake-log <file>   appends {pid, argv} at each start, --version too
const ownFlag = (f) => {
	const i = process.argv.indexOf(f);
	return i === -1 ? undefined : process.argv.splice(i, 2)[1];
};
const fakeSh = ownFlag("--fake-sh");
const fakeLog = ownFlag("--fake-log");
if (fakeLog)
	appendFileSync(
		fakeLog,
		`${JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) })}\n`,
	);

// The runner's updater (FOX-223): already up to date. A test that controls
// updates uses update-claude.mjs.
if (process.argv[2] === "--version") {
	console.log("9.9.9 (Claude Code)");
	process.exit(0);
}
if (process.argv[2] === "update") {
	console.log("Claude Code is up to date (9.9.9)");
	process.exit(0);
}

// `auth status` / `auth login` (FOX-105), shaped like the real CLI's. Only
// under CLAUDE_CONFIG_DIR (the runner sets it for auth commands when its
// option `claudeConfigDir` is given) is anything read or written there:
//   status: <dir>/.credentials.json's claudeAiOauth (refreshToken present =
//           logged in; subscriptionType; refreshTokenExpiresAt as
//           loginExpiresAt); none → loggedIn false, exit 1. Without
//           CLAUDE_CONFIG_DIR: logged in (max), no expiry, so runners in
//           tests that know nothing of logins work as before.
//   login:  appends {pid, argv} to <dir>/.fake-login-log, prints the
//           real CLI's lines with https://claude.ai/oauth/authorize?fake=<pid>,
//           then reads one line from stdin: equal to <dir>/.fake-login-code
//           (default "GOOD#CODE") → writes .credentials.json (subscriptionType
//           "max", refreshTokenExpiresAt = <dir>/.fake-login-expires in ms if
//           there, else now + 30 days), "Login successful.", exit 0; anything
//           else → "Couldn't log in: That code wasn't accepted. …", exit 1,
//           nothing written. Stdin closed with no line: exit 1.
// FOX-107 (one account per config dir):
//   status: also prints `email` (like the real CLI) from <dir>/.claude.json's
//           oauthAccount.emailAddress, when there.
//   login:  on success also writes claudeAiOauth.accountUuid from
//           <dir>/.fake-login-account (if there) into .credentials.json and
//           oauthAccount {accountUuid, emailAddress} from that file and
//           <dir>/.fake-login-email (if there) into <dir>/.claude.json.
//   sessions: the init line carries `fakeConfig` = {configDir:
//           CLAUDE_CONFIG_DIR or null, account: that dir's .credentials.json
//           claudeAiOauth.accountUuid, settings: its settings.json parsed,
//           plugins: the names in its plugins/} (null where absent; nothing
//           read without CLAUDE_CONFIG_DIR). With CLAUDE_CONFIG_DIR outside
//           the real home (a test's, never a real config dir) a session (not
//           the quota probe) appends every stdout line to its transcript
//           <dir>/projects/<cwd with every non-alphanumeric char as "-">/<session id>.jsonl.
if (process.argv[2] === "auth") {
	const dir = process.env.CLAUDE_CONFIG_DIR;
	const creds = dir && join(dir, ".credentials.json");
	const read = (f) => (existsSync(f) ? readFileSync(f, "utf8").trim() : undefined);
	const emailIn = (d) => {
		try {
			return JSON.parse(read(join(d, ".claude.json")) ?? "{}").oauthAccount?.emailAddress;
		} catch {
			return undefined;
		}
	};
	if (process.argv[3] === "status") {
		if (!dir) {
			process.stdout.write(
				`${JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", loginExpiresAt: null }, null, 2)}\n`,
			);
			process.exit(0);
		}
		let o;
		try {
			o = JSON.parse(read(creds) ?? "{}").claudeAiOauth;
		} catch {}
		const loggedIn = Boolean(o?.refreshToken);
		process.stdout.write(
			`${JSON.stringify(
				{
					loggedIn,
					authMethod: loggedIn ? "claude.ai" : "none",
					...(loggedIn && o.subscriptionType && { subscriptionType: o.subscriptionType }),
					...(loggedIn && emailIn(dir) && { email: emailIn(dir) }),
					loginExpiresAt:
						loggedIn && o.refreshTokenExpiresAt
							? new Date(o.refreshTokenExpiresAt).toISOString()
							: null,
				},
				null,
				2,
			)}\n`,
		);
		process.exit(loggedIn ? 0 : 1);
	}
	if (process.argv[3] === "login") {
		if (dir)
			appendFileSync(
				join(dir, ".fake-login-log"),
				`${JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) })}\n`,
			);
		process.stdout.write(
			`Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?fake=${process.pid}\nPaste code here if prompted > `,
		);
		const rl = createInterface({ input: process.stdin });
		let done = false;
		rl.on("line", (line) => {
			if (done) return;
			done = true;
			const want = (dir && read(join(dir, ".fake-login-code"))) || "GOOD#CODE";
			if (line.trim() !== want) {
				process.stdout.write(
					"Couldn't log in: That code wasn't accepted. It may be incomplete, expired, already used, or from an earlier sign-in attempt. Sign in again to get a new code.\n",
				);
				process.exit(1);
			}
			if (dir) {
				const account = read(join(dir, ".fake-login-account"));
				const expires =
					Number(read(join(dir, ".fake-login-expires"))) ||
					Date.now() + 30 * 86_400_000;
				writeFileSync(
					creds,
					JSON.stringify({
						claudeAiOauth: {
							accessToken: "fake-access",
							refreshToken: "fake-refresh",
							expiresAt: Date.now() + 8 * 3_600_000,
							refreshTokenExpiresAt: expires,
							subscriptionType: "max",
							...(account && { accountUuid: account }),
						},
					}),
					{ mode: 0o600 },
				);
				const email = read(join(dir, ".fake-login-email"));
				if (account || email) {
					const f = join(dir, ".claude.json");
					let o = {};
					try {
						o = JSON.parse(read(f) ?? "{}");
					} catch {}
					o.oauthAccount = {
						...(account && { accountUuid: account }),
						...(email && { emailAddress: email }),
					};
					writeFileSync(f, JSON.stringify(o), { mode: 0o600 });
				}
			}
			process.stdout.write("Login successful.\n");
			process.exit(0);
		});
		rl.on("close", () => {
			if (!done) process.exit(1);
		});
		// The rest of this file is the session fake: never reached here.
		await new Promise(() => {});
	} else process.exit(2);
}

const flag = (f) => {
	const i = process.argv.indexOf(f);
	return i === -1 ? undefined : process.argv[i + 1];
};
const resumed = flag("--resume");
const id = flag("--session-id") ?? resumed;
const replay = process.argv.includes("--replay-user-messages");
const probe = process.argv.includes("--no-session-persistence");
if (probe)
	appendFileSync(
		".fake-probe-log",
		`${JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) })}\n`,
	);
// FOX-107: what this claude's config dir holds, and its transcript.
const configDir = process.env.CLAUDE_CONFIG_DIR;
const readJson = (f) => {
	try {
		return JSON.parse(readFileSync(f, "utf8"));
	} catch {
		return null;
	}
};
const fakeConfig = () => {
	if (!configDir) return { configDir: null, account: null, settings: null, plugins: null };
	let plugins = null;
	try {
		plugins = readdirSync(join(configDir, "plugins")).sort();
	} catch {}
	return {
		configDir,
		account: readJson(join(configDir, ".credentials.json"))?.claudeAiOauth?.accountUuid ?? null,
		settings: readJson(join(configDir, "settings.json")),
		plugins,
	};
};
// Never in the real one. The runner's temp dir cannot say which is a test's: a
// sandboxed claude has a TMPDIR of its own (FOX-316).
const transcript =
	configDir &&
	!probe &&
	id &&
	!realpathSync(configDir).startsWith(`${userInfo().homedir}/`)
		? join(configDir, "projects", process.cwd().replace(/[^A-Za-z0-9]/g, "-"), `${id}.jsonl`)
		: undefined;
if (transcript) mkdirSync(dirname(transcript), { recursive: true });
/** Writes a stdout line as it is. */
const write = (o) => {
	const line = `${JSON.stringify(o)}\n`;
	if (transcript) appendFileSync(transcript, line);
	process.stdout.write(line);
};
const TIME_FIELD = {
	user: "timestamp",
	assistant: "timestamp",
	result: "written_at",
	tool_progress: "written_at",
	command_lifecycle: "written_at",
	rate_limit_event: "written_at",
	system: "written_at",
};
/** Writes a stdout line with its time, for the kinds the real CLI dates. */
const out = (o) => {
	const field = o.subtype !== "thinking_tokens" && TIME_FIELD[o.type];
	write(field ? { [field]: new Date().toISOString(), ...o } : o);
};
// Like the real CLI, every turn opens with this line (also one claude starts
// by itself); pid lets a test tell one process from the next.
const init = () => out({
	type: "system",
	subtype: "init",
	session_id: id,
	cwd: process.cwd(),
	model: "fake",
	resumed: Boolean(resumed),
	permissionMode: flag("--permission-mode") ?? "default",
	slash_commands: ["compact", "review", "doctor"],
	terminal_slash_commands: ["doctor", "color"],
	argv: process.argv.slice(2),
	foxEnv: Object.fromEntries(
		Object.entries(process.env).filter(([k]) => k.startsWith("FOX_")),
	),
	claudeEnv: Object.fromEntries(
		Object.entries(process.env).filter(([k]) =>
			/^(CLAUDE_CODE_DISABLE_BACKGROUND_TASKS|BASH_(DEFAULT|MAX)_TIMEOUT_MS|CLAUDE_CODE_AUTO_COMPACT_WINDOW|CLAUDE_CODE_DISABLE_ATTACHMENTS)$/.test(k),
		),
	),
	pid: process.pid,
	run: crypto.randomUUID().slice(0, 8),
	fakeConfig: fakeConfig(),
});
const tasks = (list) =>
	out({ type: "system", subtype: "background_tasks_changed", tasks: list, session_id: id });

// stdin is read all the time, like the real CLI: user lines wait in a queue
// (each with a command_lifecycle "queued" line when it carries a uuid) until
// the turn before them ends; control requests are answered at once.
const queue = [];
let closed = false;
let wakeMain = () => {};
/** The turn in flight: `abort` is what an interrupt calls. */
let current;
/** can_use_tool requests waiting for their control_response, by request_id. */
const answers = new Map();
const lifecycle = (uuid, state) => {
	if (typeof uuid === "string")
		out({ type: "command_lifecycle", command_uuid: uuid, state, session_id: id });
};
const newToolId = () => `toolu_${crypto.randomUUID().slice(0, 8)}`;
/** An assistant line; `parent` makes it a subagent's (parent_tool_use_id). */
const assistant = (content, parent) =>
	out({
		type: "assistant",
		session_id: id,
		...(parent && { parent_tool_use_id: parent }),
		message: { role: "assistant", content },
	});
const toolResult = (toolUseId, content, isError, parent, toolUseResult) =>
	out({
		type: "user",
		...(toolUseResult !== undefined && { tool_use_result: toolUseResult }),
		session_id: id,
		...(parent && { parent_tool_use_id: parent }),
		message: {
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: toolUseId,
					content,
					...(isError !== undefined && { is_error: isError }),
				},
			],
		},
	});
const reply = (requestId, response) =>
	out({
		type: "control_response",
		response: { subtype: "success", request_id: requestId, response },
	});

function onLine(msg) {
	if (msg.type === "control_response") {
		answers.get(msg.response?.request_id)?.(msg.response);
		return;
	}
	if (msg.type === "control_request") {
		const sub = msg.request?.subtype;
		if (sub === "initialize") return initialize(msg);
		if (sub === "interrupt") {
			reply(msg.request_id, { still_queued: queue.map((m) => m.uuid).filter(Boolean) });
			current?.abort();
			return;
		}
		if (sub === "cancel_async_message") {
			const i = queue.findIndex((m) => m.uuid === msg.request.message_uuid);
			if (i !== -1) {
				queue.splice(i, 1);
				lifecycle(msg.request.message_uuid, "cancelled");
			}
			reply(msg.request_id, {
				cancelled: i !== -1,
				...(i !== -1 && { message_uuid: msg.request.message_uuid }),
			});
		}
		return;
	}
	if (msg.type !== "user") return;
	queue.push(msg);
	lifecycle(msg.uuid, "queued");
	wakeMain();
}
createInterface({ input: process.stdin })
	.on("line", (l) => onLine(JSON.parse(l)))
	.on("close", () => {
		closed = true;
		wakeMain();
	});
async function nextUser() {
	current = undefined;
	while (!queue.length && !closed)
		await new Promise((r) => {
			wakeMain = r;
		});
	return queue.shift();
}

function initialize(msg) {
	if (existsSync(".fake-slash-fail")) process.exit(3);
	if (existsSync(".fake-slash-hang")) return;
	let own = [];
	try {
		own = readdirSync(".claude/commands")
			.filter((f) => f.endsWith(".md"))
			.map((f) => ({
				name: f.slice(0, -3),
				description: `${f.slice(0, -3)} (project)`,
				argumentHint: "",
			}));
	} catch {}
	reply(msg.request_id, {
		commands: [
			...own,
			{ name: "compact", description: "Clear history but keep a summary", argumentHint: "<instructions>" },
			{ name: "review", description: "Review a pull request", argumentHint: "" },
			{ name: "doctor", description: "Diagnose the installation", argumentHint: "" },
			{ name: "color", description: "Set the prompt color", argumentHint: "" },
		],
	});
}

/** Waits ms, or less if the turn is interrupted. */
const pause = (ms) =>
	new Promise((r) => {
		const t = setTimeout(r, ms);
		current.onAbort.push(() => {
			clearTimeout(t);
			r();
		});
	});

const QUESTION = {
	question: "Which color?",
	header: "Color",
	multiSelect: false,
	options: [
		{ label: "Red", description: "warm" },
		{ label: "Blue", description: "cool" },
	],
};

const REJECTED = "The user doesn't want to proceed with this tool use.";

/** Asks the owner through can_use_tool; the answer, undefined when an interrupt cancelled it. */
async function canUseTool(tool, input, toolUseId, extra = {}) {
	const requestId = crypto.randomUUID();
	out({
		type: "control_request",
		request_id: requestId,
		request: {
			subtype: "can_use_tool",
			tool_name: tool,
			display_name: tool,
			input,
			tool_use_id: toolUseId,
			...extra,
		},
	});
	// Like the real CLI, an interrupt cancels the question.
	const r = await new Promise((resolve) => {
		answers.set(requestId, resolve);
		current.onAbort.push(() => {
			out({ type: "control_cancel_request", request_id: requestId });
			resolve(undefined);
		});
	});
	answers.delete(requestId);
	return r;
}

async function ask(bash) {
	if (flag("--permission-prompt-tool") !== "stdio") return "no-prompt-tool";
	const toolUseId = `toolu_${crypto.randomUUID().slice(0, 8)}`;
	const tool = bash === undefined ? "AskUserQuestion" : "Bash";
	const input = bash === undefined ? { questions: [QUESTION] } : { command: bash };
	out({
		type: "assistant",
		session_id: id,
		message: {
			role: "assistant",
			content: [
				{ type: "tool_use", id: toolUseId, name: tool, input },
			],
		},
	});
	const r = await canUseTool(tool, input, toolUseId, {
		requires_user_interaction: true,
	});
	if (!r) {
		toolResult(toolUseId, REJECTED, true);
		return "interrupted";
	}
	const allowed = r.response?.behavior === "allow";
	const picked = r.response?.updatedInput?.answers ?? {};
	toolResult(
		toolUseId,
		allowed
			? `answered: ${JSON.stringify(picked)}`
			: `denied: ${r.response?.message ?? ""}`,
		!allowed,
	);
	if (bash !== undefined)
		return allowed ? "ran" : `denied: ${r.response?.message ?? ""}`;
	return allowed ? Object.values(picked).join(",") || "allowed" : "denied";
}

/** Whether a PreToolUse hook of --settings (a JSON string) answers "ask" for tool `name`. */
function hookAsks(name) {
	const { hooks } = JSON.parse(flag("--settings") ?? "{}");
	return (hooks?.PreToolUse ?? [])
		.filter(({ matcher }) => new RegExp(`^(?:${matcher})$`).test(name))
		.flatMap((m) => m.hooks)
		.some(({ command }) => {
			const said = execFileSync("sh", ["-c", command], { encoding: "utf8" });
			return said && JSON.parse(said).hookSpecificOutput.permissionDecision === "ask";
		});
}

/** Does the edit on disk; throws like the tool would refuse it. */
function writeEdit(name, input) {
	if (name === "Write") return writeFileSync(input.file_path, input.content);
	if (name === "NotebookEdit") {
		const nb = JSON.parse(readFileSync(input.notebook_path, "utf8"));
		const cell = nb.cells.find((c) => c.id === input.cell_id);
		if (!cell) throw new Error(`no cell ${input.cell_id}`);
		cell.source = input.new_source;
		return writeFileSync(input.notebook_path, JSON.stringify(nb));
	}
	const text = readFileSync(input.file_path, "utf8");
	if (!text.includes(input.old_string)) throw new Error("String to replace not found in file.");
	writeFileSync(input.file_path, text.replace(input.old_string, () => input.new_string));
}

/** One "EDIT": asks first if a hook says so; the result text. */
async function edit({ name, input }) {
	const toolUseId = newToolId();
	const file = basename(input.file_path ?? input.notebook_path);
	const refuse = (why) => {
		toolResult(toolUseId, why, true);
		return `not edited ${file}: ${why}`;
	};
	assistant([{ type: "tool_use", id: toolUseId, name, input }]);
	if (hookAsks(name)) {
		if (flag("--permission-prompt-tool") !== "stdio") return refuse("no permission");
		const r = await canUseTool(name, input, toolUseId);
		if (!r) return refuse(REJECTED);
		if (r.response?.behavior !== "allow") return refuse(r.response?.message ?? "denied");
		input = r.response.updatedInput ?? input;
	}
	try {
		writeEdit(name, input);
	} catch (e) {
		return refuse(e.message);
	}
	toolResult(toolUseId, `The file ${file} has been updated.`);
	return `edited ${file}`;
}

/** Runs a bash script to its end (or the interrupt); the result text. */
async function runScript(b64) {
	const command = Buffer.from(b64, "base64").toString("utf8");
	const toolUseId = newToolId();
	assistant([{ type: "tool_use", id: toolUseId, name: "Bash", input: { command } }]);
	const said = await new Promise((r) => {
		const p = spawn("bash", ["-c", command], {
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let text = "";
		for (const s of [p.stdout, p.stderr])
			s.on("data", (b) => {
				text += b;
			});
		p.on("error", (e) => r(`SH -1\n${e.message}`));
		p.on("close", (code) => r(`SH ${code}\n${text}`));
		current.onAbort.push(() => {
			try {
				process.kill(-p.pid, "SIGKILL");
			} catch {}
		});
	});
	toolResult(toolUseId, said);
	return said;
}

const costDir = join(tmpdir(), "fox-fake-claude-cost");
mkdirSync(costDir, { recursive: true });
const costFile = join(costDir, String(id));
let cost = 0;
try {
	cost = Number(readFileSync(costFile, "utf8")) || 0;
} catch {}
const tokensFile = `${costFile}.tokens`;
let tokens = [0, 0, 0, 0];
try {
	tokens = JSON.parse(readFileSync(tokensFile, "utf8"));
} catch {}
const endingsFile = `${costFile}.endings`;
/** How this turn ends ("ENDINGS"), taken off the plan. */
function nextEnding() {
	const [ending, ...rest] = readJson(endingsFile) ?? [];
	if (ending !== undefined) writeFileSync(endingsFile, JSON.stringify(rest));
	return ending;
}
/** The real CLI's result `modelUsage`: per model, cumulative like total_cost_usd. */
const modelUsage = () => ({
	"claude-fake": {
		inputTokens: tokens[0],
		cacheCreationInputTokens: tokens[1],
		cacheReadInputTokens: tokens[2],
		outputTokens: tokens[3],
		costUSD: cost,
	},
});

let turn = 0;
for (let msg = await nextUser(); msg; msg = await nextUser()) {
	const aborts = [];
	let aborted = false;
	current = {
		onAbort: aborts,
		abort: () => {
			aborted = true;
			for (const f of aborts.splice(0)) f();
		},
	};
	const content = msg.message.content;
	let text = content
		.filter((c) => c.type === "text")
		.map((c) => c.text)
		.join("");
	if (probe && existsSync(".fake-probe"))
		text = readFileSync(".fake-probe", "utf8").trim();
	if (probe && text === "DIE") process.exit(2);
	// Image blocks: the reply names each one's type and decoded size, so a
	// test can tell claude got them.
	const seen = content
		.filter((c) => c.type === "image")
		.map((c) => `${c.source.media_type} ${Buffer.from(c.source.data, "base64").length}B`);
	// "LAG <ms> rest": claude took it off the queue but says so only later.
	const lag = /^LAG (\d+) ([^]*)$/.exec(text);
	if (lag) {
		text = lag[2];
		await pause(Number(lag[1]));
	}
	// "EMIT <b64>" / "AFTER <b64>" lines: raw stdout lines for this turn or
	// for a turn claude starts by itself after it.
	const decode = (b64) => JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
	const raw = (kind) =>
		text
			.split("\n")
			.filter((l) => l.startsWith(`${kind} `))
			.map((l) => decode(l.slice(kind.length + 1)));
	const emits = raw("EMIT");
	const afters = raw("AFTER");
	const timed = [...text.matchAll(/^AT (\d+) (\S+)$/gm)].map((m) => ({
		ms: Number(m[1]),
		line: decode(m[2]),
	}));
	const [plan] = raw("ENDINGS");
	if (plan) writeFileSync(endingsFile, JSON.stringify(plan));
	if (emits.length || afters.length || timed.length || plan)
		text = text
			.split("\n")
			.filter((l) => !/^(EMIT|AFTER|ENDINGS|AT \d+) /.test(l))
			.join("\n");
	if (await interrupted(aborted, msg)) continue;
	lifecycle(msg.uuid, "started");
	init();
	if (replay) out({ ...msg, session_id: id });
	for (const o of emits) write({ ...o, session_id: id });
	const mine = current;
	for (const { ms, line } of timed)
		setTimeout(() => {
			if (current === mine && !aborted) out({ ...line, session_id: id });
		}, ms).unref();
	turn++;
	const last = text.split("\n").at(-1) ?? "";
	const rate = /^RATE ([\d.]+) ([\d.]+)(?: (\d+)(?: (\d+))?)?$/.exec(last);
	const reject = /^REJECT (\d+)( EXIT)?$/.exec(last);
	const sec = Math.ceil(Date.now() / 1000);
	const resetsAt = sec + Number(rate ? (rate[3] ?? 3600) : reject?.[1]);
	if (rate || reject) {
		const five = rate ? Number(rate[1]) : 1;
		const status = reject ? "rejected" : "allowed";
		out({
			type: "rate_limit_event",
			rate_limit_info: {
				status,
				resetsAt,
				rateLimitType: "five_hour",
				overageStatus: "rejected",
				isUsingOverage: false,
				unifiedWindows: {
					five_hour: { utilization: five, resetsAt, status },
					seven_day: {
						utilization: rate ? Number(rate[2]) : 0.5,
						resetsAt: rate?.[3] ? sec + Number(rate[4] ?? rate[3]) : sec + 7 * 86400,
						status: "allowed",
					},
				},
			},
			session_id: id,
		});
	}
	if (reject?.[2]) process.exit(1);
	if (reject) {
		out({
			type: "result",
			subtype: "success",
			is_error: true,
			session_id: id,
			result: `Claude AI usage limit reached|${resetsAt}`,
			num_turns: turn,
			// A refused turn costs nothing; the total stays cumulative.
			total_cost_usd: cost,
			modelUsage: modelUsage(),
			duration_ms: 5,
		});
		continue;
	}
	const tool = /^TOOL ([^]+)$/.exec(text);
	const tj = /^TOOLJSON ([^]+)$/.exec(text);
	const call = tool
		? { name: "Bash", input: { command: tool[1] }, result: tool[1] }
		: tj && JSON.parse(tj[1]);
	if (call) {
		const toolUseId = newToolId();
		assistant([{ type: "tool_use", id: toolUseId, name: call.name, input: call.input }]);
		if (call.delayMs) await new Promise((r) => setTimeout(r, call.delayMs));
		toolResult(toolUseId, call.result ?? "", call.isError, undefined, call.toolUseResult);
	}
	// "READIMG <n>": a Read of a PNG of n bytes (0: a 1×1 one), its
	// tool_result an image block and its tool_use_result the same data
	// again under file.base64, like the CLI.
	const readImg = /^READIMG (\d+)$/.exec(text);
	if (readImg) {
		const data = png(Number(readImg[1])).toString("base64");
		const toolUseId = newToolId();
		assistant([{ type: "tool_use", id: toolUseId, name: "Read", input: { file_path: "/w/shot.png" } }]);
		toolResult(
			toolUseId,
			[{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
			undefined,
			undefined,
			{ type: "image", file: { base64: data, type: "image/png", originalSize: data.length } },
		);
	}
	// "TOOLS <n> <ms>": n parallel tool calls (Bash first), all answered after ms.
	const tools = /^TOOLS (\d+) (\d+)$/.exec(text);
	if (tools) {
		const names = ["Bash", "Read", "Grep", "Glob", "WebFetch"];
		const ids = Array.from({ length: Number(tools[1]) }, newToolId);
		assistant([{ type: "thinking", thinking: "" }]);
		for (const [i, tid] of ids.entries())
			assistant([
				{
					type: "tool_use",
					id: tid,
					name: names[i % names.length],
					input: { command: `tool ${i}` },
				},
			]);
		await pause(Number(tools[2]));
		for (const tid of ids) toolResult(tid, "done");
	}
	// "SUBAGENT <ms>": an Agent tool call whose subagent runs a Grep for ms,
	// writing all the while (lines with parent_tool_use_id, and a
	// thinking_tokens line, which has no such field).
	const agent = /^SUBAGENT (\d+)$/.exec(text);
	if (agent) {
		const aid = newToolId();
		const gid = newToolId();
		assistant([
			{ type: "tool_use", id: aid, name: "Agent", input: { prompt: "look" } },
		]);
		assistant(
			[
				{ type: "text", text: "subagent says" },
				{ type: "tool_use", id: gid, name: "Grep", input: { pattern: "x" } },
			],
			aid,
		);
		out({ type: "system", subtype: "thinking_tokens", session_id: id, tokens: 10 });
		for (let left = Number(agent[1]); left > 0; left -= 500) {
			await pause(Math.min(500, left));
			assistant([{ type: "text", text: "…" }], aid);
		}
		toolResult(gid, "found", undefined, aid);
		toolResult(aid, "agent done");
	}
	// "BGTASKS <n> <ms>": n background tasks started in this turn (like the
	// real CLI: background_tasks_changed, then a backgrounded task_started);
	// ms after the turn ends they finish (task_updated, task_notification,
	// an empty list) and claude starts a turn by itself to report them.
	const bgTasks = /^BGTASKS (\d+) (\d+)$/.exec(text);
	const bgIds = Array.from(
		{ length: Number(bgTasks?.[1] ?? 0) },
		(_, i) => `bt${turn}x${i}`,
	);
	for (const [i, tid] of bgIds.entries()) {
		tasks(
			bgIds
				.slice(0, i + 1)
				.map((t) => ({ task_id: t, task_type: "local_bash", description: t })),
		);
		out({
			type: "system",
			subtype: "task_started",
			task_id: tid,
			description: tid,
			is_backgrounded: true,
			task_type: "local_bash",
			session_id: id,
		});
	}
	// "SELF <ms>" / "BG <ms>": a background task that, <ms> after this turn
	// ends, makes claude start a turn by itself (BG also lists the task).
	const self = /^(SELF|BG) (\d+)$/.exec(text);
	if (self?.[1] === "BG") tasks([{ task_id: "bg1", task_type: "local_agent" }]);
	const big = /^BIG (\d+)$/.exec(text);
	const sleep = /^SLEEP (\d+)$/m.exec(text);
	const bash = /^BASH (.+)$/.exec(text);
	const editCall = /^EDIT (\{[^]+\})$/.exec(text);
	cost += Number(/^COST (\d+(?:\.\d+)?)$/m.exec(text)?.[1] ?? 0.001);
	writeFileSync(costFile, String(cost));
	const used = /^USAGE (\d+) (\d+) (\d+) (\d+)$/m.exec(text);
	const add = used ? used.slice(1).map(Number) : [10, 100, 900, 20];
	tokens = tokens.map((n, i) => n + add[i]);
	writeFileSync(tokensFile, JSON.stringify(tokens));
	if (sleep) await pause(Number(sleep[1]));
	if (await interrupted(aborted, msg)) continue;
	const ending = probe ? undefined : nextEnding();
	if (ending === "exit") process.exit(1);
	if (ending) {
		out({
			type: "result",
			session_id: id,
			num_turns: turn,
			total_cost_usd: cost,
			modelUsage: modelUsage(),
			duration_ms: 5,
			...ending,
		});
		continue;
	}
	const script = probe ? undefined : (/^SH (\S+)$/m.exec(text)?.[1] ?? fakeSh);
	const reply = script
		? await runScript(script)
		: big
		? "x".repeat(Number(big[1]))
		: text === "ASK"
			? await ask()
			: bash
				? await ask(bash[1])
				: editCall
					? await edit(JSON.parse(editCall[1]))
					: artTurn(id, text, process.cwd())?.say ??
					`echo: ${text}${seen.length ? ` [圖：${seen.join(", ")}]` : ""}`;
	if (await interrupted(aborted, msg, true)) continue;
	out({
		type: "assistant",
		session_id: id,
		message: { role: "assistant", content: [{ type: "text", text: reply }] },
	});
	out({
		type: "result",
		subtype: "success",
		session_id: id,
		result: big ? "big" : reply,
		num_turns: turn,
		total_cost_usd: cost,
			modelUsage: modelUsage(),
		duration_ms: 5,
	});
	if (bgTasks) {
		await new Promise((r) => setTimeout(r, Number(bgTasks[2])));
		for (const tid of bgIds) {
			out({
				type: "system",
				subtype: "task_updated",
				task_id: tid,
				patch: { status: "completed", end_time: Date.now() },
				session_id: id,
			});
			out({
				type: "system",
				subtype: "task_notification",
				task_id: tid,
				status: "completed",
				session_id: id,
			});
		}
		tasks([]);
	}
	if (afters.length) {
		await new Promise((r) => setTimeout(r, 300));
		init();
		for (const o of afters) write({ ...o, session_id: id });
		out({
			type: "assistant",
			session_id: id,
			message: { role: "assistant", content: [{ type: "text", text: "self turn done" }] },
		});
		out({
			type: "result",
			subtype: "success",
			session_id: id,
			result: "self turn done",
			num_turns: turn,
			total_cost_usd: cost,
			modelUsage: modelUsage(),
			duration_ms: 5,
		});
	}
	if (self || bgTasks) {
		if (self) await new Promise((r) => setTimeout(r, Number(self[2])));
		if (self?.[1] === "BG") tasks([]);
		init();
		await new Promise((r) => setTimeout(r, 300));
		out({
			type: "assistant",
			session_id: id,
			message: { role: "assistant", content: [{ type: "text", text: "task done" }] },
		});
		out({
			type: "result",
			subtype: "success",
			session_id: id,
			result: "task done",
			num_turns: turn,
			total_cost_usd: cost,
			modelUsage: modelUsage(),
			duration_ms: 5,
		});
	}
}

/**
 * After an interrupt the real CLI writes its marker line and an
 * error_during_execution result, and the turn is over.
 */
async function interrupted(aborted, msg, tool = false) {
	if (!aborted) return false;
	out({
		type: "user",
		session_id: id,
		message: {
			role: "user",
			content: [
				{
					type: "text",
					text: tool
						? "[Request interrupted by user for tool use]"
						: "[Request interrupted by user]",
				},
			],
		},
	});
	out({
		type: "result",
		subtype: "error_during_execution",
		is_error: true,
		session_id: id,
		num_turns: turn,
		total_cost_usd: cost,
			modelUsage: modelUsage(),
		duration_ms: 5,
	});
	lifecycle(msg.uuid, "cancelled");
	return true;
}
