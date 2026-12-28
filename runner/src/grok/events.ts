/**
 * Pure translations between what Grok CLI prints in headless mode
 * (`--output-format streaming-messages-json`) and the claude stream-json the
 * runner and the page read. What the CLI was seen to do:
 * `.claude/refs/grok-cli.md`.
 */
import { sniffImage } from "@fox/shared";

export type Obj = Record<string, unknown>;

export const isObj = (v: unknown): v is Obj =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** Without a reset time in the error, a used-up quota is tried again after this. */
export const QUOTA_RETRY_MS = 3_600_000;

const QUOTA =
	/usage[ _-]limit|usage[ _-]exhausted|weekly limit|spending[ _-]limit|spending cap|credit limit|out of credits|insufficient_quota|usage balance exhausted|rate limit for your plan|"?http_status"?:\s*402/i;
const ISO_TIME =
	/\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)/g;

/**
 * When a used-up quota is worth trying again (ms), or undefined for any
 * other error: the last future time the text names, else an hour from now.
 */
export function quotaRetryAt(text: string, now: number): number | undefined {
	if (!QUOTA.test(text)) return undefined;
	const named = [...text.matchAll(ISO_TIME)]
		.map((m) => Date.parse(m[0]))
		.filter((t) => t > now);
	return named.length ? Math.max(...named) : now + QUOTA_RETRY_MS;
}

/**
 * Grok retries a 429 by itself and then only says that its time ran out; the
 * server's reason is in its own log. The last one of this session since the
 * run began.
 */
export function hiddenReason(
	log: string,
	session: string,
	since: number,
): string | undefined {
	for (const line of log.split("\n").reverse()) {
		if (!line.includes(session) || !line.includes("inference_retry")) continue;
		try {
			const o = JSON.parse(line) as Obj;
			const at = Date.parse(str(o.ts));
			if (o.sid !== session || at < since) continue;
			if (isObj(o.ctx) && str(o.ctx.reason)) return str(o.ctx.reason);
		} catch {
			// a line cut off by the tail read
		}
	}
	return undefined;
}

/** Grok's name for the tool the page answers with a question card. */
export const GROK_ASK = "ask_user_question";
const CLAUDE_ASK = "AskUserQuestion";

/** `ask_user_question`'s input as claude's AskUserQuestion has it. */
export function askInput(input: unknown): Obj {
	const list =
		isObj(input) && Array.isArray(input.questions) ? input.questions : [];
	return {
		questions: list.filter(isObj).map((q) => ({
			question: str(q.question),
			header: str(q.header),
			multiSelect: (q.multiSelect ?? q.multi_select) === true,
			options: (Array.isArray(q.options) ? q.options : []).map((o) =>
				isObj(o)
					? { label: str(o.label), description: str(o.description) }
					: { label: String(o), description: "" },
			),
		})),
	};
}

/** What Grok is told, from the can_use_tool answer the runner wrote. */
export function answerText(response: unknown): string {
	const r = isObj(response) ? response : {};
	if (r.behavior !== "allow")
		return str(r.message) || "The user did not answer the question.";
	const input = isObj(r.updatedInput) ? r.updatedInput : {};
	const answers = Object.entries(isObj(input.answers) ? input.answers : {});
	return answers.length === 1
		? `The user answered: ${answers[0]?.[1]}`
		: `The user answered:\n${answers.map(([q, a]) => `- ${q} ${a}`).join("\n")}`;
}

const DENIED = /^Hook denied:\s*/;

/** An image file as a content block; undefined when it is not one we show. */
function imageBlock(
	path: string,
	read: (p: string) => Buffer,
): Obj | undefined {
	let bytes: Buffer;
	try {
		bytes = read(path);
	} catch {
		return undefined;
	}
	const type = sniffImage(bytes);
	return type
		? {
				type: "image",
				source: {
					type: "base64",
					media_type: type,
					data: bytes.toString("base64"),
				},
			}
		: undefined;
}

/** A tool's output: many are JSON for programs, with the readable text inside. */
function toolOutput(text: string, read: (p: string) => Buffer): unknown {
	if (!text.startsWith("{")) return text;
	let o: unknown;
	try {
		o = JSON.parse(text);
	} catch {
		return text;
	}
	if (!isObj(o)) return text;
	if (typeof o.output_for_prompt === "string") return o.output_for_prompt;
	if (/^Image/.test(str(o.type)) && str(o.path)) {
		const image = imageBlock(str(o.path), read);
		if (image) return [{ type: "text", text: str(o.path) }, image];
	}
	return text;
}

/**
 * Rewrites one run's assistant / user lines. `run` makes the message ids
 * unique: Grok counts them from msg_1 in every run.
 */
export class LineMapper {
	readonly #run: string;
	readonly #read: (path: string) => Buffer;
	/** Calls of the question tool, whose answer comes back as a denial. */
	readonly #asks = new Set<string>();

	constructor(run: string, read: (path: string) => Buffer) {
		this.#run = run;
		this.#read = read;
	}

	map(line: Obj): Obj {
		const m = line.message;
		if (!isObj(m) || !Array.isArray(m.content)) return line;
		return {
			...line,
			message: {
				...m,
				...(str(m.id) && { id: `${this.#run}-${m.id}` }),
				content: m.content.map((b) => (isObj(b) ? this.#block(b) : b)),
			},
		};
	}

	#block(b: Obj): Obj {
		if (b.type === "tool_use" && b.name === GROK_ASK) {
			this.#asks.add(str(b.id));
			return { ...b, name: CLAUDE_ASK, input: askInput(b.input) };
		}
		if (b.type !== "tool_result" || typeof b.content !== "string") return b;
		if (this.#asks.has(str(b.tool_use_id)) && DENIED.test(b.content))
			return { ...b, content: b.content.replace(DENIED, ""), is_error: false };
		return { ...b, content: toolOutput(b.content, this.#read) };
	}
}

/** What a session has used so far; claude's results count per session, Grok's per run. */
export interface UsageTotal {
	costUsd: number;
	models: Record<string, Record<string, number>>;
}

/** `total` plus one Grok result's counts. */
export function addUsage(total: UsageTotal, result: Obj): UsageTotal {
	const models = structuredClone(total.models);
	for (const [name, u] of Object.entries(
		isObj(result.modelUsage) ? result.modelUsage : {},
	)) {
		if (!isObj(u)) continue;
		const sum = models[name] ?? {};
		models[name] = sum;
		for (const [k, n] of Object.entries(u))
			if (typeof n === "number") sum[k] = (sum[k] ?? 0) + n;
	}
	const cost = result.total_cost_usd;
	return {
		costUsd: total.costUsd + (typeof cost === "number" ? cost : 0),
		models,
	};
}

export interface AdapterArgs {
	/** The Grok CLI executable. */
	grok: string;
	session: string;
	rules: string[];
	/** Grok tools and rules taken away from the session. */
	disallowed: string[];
	deny: string[];
}

/** claude's file-editing tools → Grok's. */
const EDIT_TOOLS = ["Edit", "Write"];
const GROK_EDIT_TOOLS = ["write", "search_replace"];

/**
 * The claude arguments a session is started with, as far as Grok has an
 * equivalent. Not passed on: --add-dir (Grok refuses it on a resume; its
 * tools reach other directories anyway) and --plugin-dir.
 */
export function parseAdapterArgs(argv: readonly string[]): AdapterArgs {
	const all = (flag: string) => {
		const out: string[] = [];
		for (let i = 0; i < argv.length; i++) {
			if (argv[i] !== flag) continue;
			while (argv[i + 1] !== undefined && !argv[i + 1]?.startsWith("--"))
				out.push(argv[++i] as string);
		}
		return out;
	};
	const one = (flag: string) => {
		const i = argv.indexOf(flag);
		return i < 0 ? undefined : argv[i + 1];
	};
	const grok = one("--grok-bin");
	const session = one("--session-id") ?? one("--resume");
	if (!grok || !session)
		throw new Error("grok adapter: needs --grok-bin and a session id");
	const denied = all("--disallowedTools");
	const rules: string[] = [];
	argv.forEach((a, i) => {
		const text = argv[i + 1];
		if (a === "--append-system-prompt" && text) rules.push(text);
	});
	return {
		grok,
		session,
		rules,
		disallowed: EDIT_TOOLS.some((t) => denied.includes(t))
			? GROK_EDIT_TOOLS
			: [],
		deny: denied.some((t) => t.startsWith("Bash(git push"))
			? ["Bash(git push*)"]
			: [],
	};
}
