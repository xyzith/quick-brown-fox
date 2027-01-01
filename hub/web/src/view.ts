/**
 * claude stream-json events → what the chat shows. Pure; no DOM.
 * The runner numbers events per session (seq); history and live events are
 * merged here by seq.
 */
import {
	type ImageAttachment,
	isBase64,
	isImageType,
	resultError,
	type SessionHistory,
} from "../../../shared/src/index.ts";
import { isObj, num, type Obj, str } from "./guards.ts";
import { plural } from "./plural.ts";
import {
	type SystemEvent,
	systemLine,
	taskNotice,
	wakeupLine,
} from "./system-events.ts";
import { inputDiff, settledDiff, type ToolDiff } from "./tool-diff.ts";

/** When an item happened (ms), as its line recorded it; absent on old lines. */
interface Timed {
	at?: number;
}

export type ChatItem =
	| { kind: "init"; seq: number; model?: string; cwd?: string }
	| (Timed & {
			kind: "user";
			seq: number;
			text: string;
			uuid?: string;
			images?: ChatImage[];
	  })
	| (Timed & { kind: "assistant"; seq: number; text: string })
	| (Timed & {
			kind: "tool";
			seq: number;
			id: string;
			name: string;
			summary: string;
			result?: { isError: boolean; preview: string; images?: ChatImage[] };
			/** Edit / Write: what changed (see tool-diff.ts). */
			diff?: ToolDiff;
	  })
	| (Timed & {
			kind: "result";
			seq: number;
			ok: boolean;
			text?: string;
			costUsd?: number;
			durationMs?: number;
			turns?: number;
			/** The owner stopped this turn (session.interrupt). */
			interrupted?: boolean;
	  })
	| { kind: "notice"; seq: number; text: string }
	/** One of claude's own events (FOX-12, system-events.ts). */
	| { kind: "system"; seq: number; event: SystemEvent; text: string }
	| AskItem;

export interface Question {
	question: string;
	header?: string;
	multiSelect: boolean;
	options: { label: string; description?: string }[];
}

/**
 * claude is blocked on the user: a can_use_tool control_request. For
 * AskUserQuestion, `questions` holds what to show; other tools get a plain
 * allow/deny with `summary`. `outcome` is set by the matching tool_result.
 */
export interface AskItem {
	kind: "ask";
	seq: number;
	requestId: string;
	toolUseId: string;
	toolName: string;
	summary: string;
	questions?: Question[];
	outcome?: { ok: boolean; text: string };
}

export type AddResult = "added" | "dup" | "gap";

/**
 * An image block of a user line or tool result (FOX-15): shown as a
 * data: URI, so only a listed media type with base64 data; anything else
 * (and the runner's `omitted` marker for one too big) is 圖片已省略.
 */
export type ChatImage = ImageAttachment | { omitted: true };

function imagesOf(content: unknown): ChatImage[] | undefined {
	if (!Array.isArray(content)) return undefined;
	const out: ChatImage[] = [];
	for (const c of content) {
		if (!isObj(c) || c.type !== "image") continue;
		const src = isObj(c.source) ? c.source : {};
		const data = str(src.data);
		out.push(
			src.type === "base64" &&
				isImageType(src.media_type) &&
				data &&
				isBase64(data)
				? { mediaType: src.media_type, data }
				: { omitted: true },
		);
	}
	return out.length ? out : undefined;
}

function cut(s: string, n: number): string {
	return s.length > n ? s.slice(0, n) : s;
}

/** Title prefix in the session and close-review lists: role, or ↳ for a worker. */
export function roleMark(
	s: { manager?: boolean; planner?: boolean },
	worker: boolean,
): string {
	if (s.manager) return "[manager] ";
	if (s.planner) return "[planner] ";
	return worker ? "↳ " : "";
}

/** One line describing a tool call, e.g. the Bash command or the file path. */
export function toolSummary(name: string, input: unknown): string {
	const i = isObj(input) ? input : {};
	const firstLine = (s: string) => cut(s.split("\n")[0], 120);
	switch (name) {
		case "Bash":
			return firstLine(str(i.command) ?? "");
		case "Read":
		case "Write":
		case "Edit":
		case "MultiEdit":
		case "NotebookEdit":
			return firstLine(str(i.file_path) ?? str(i.notebook_path) ?? "");
		case "Grep":
			return firstLine(
				[str(i.pattern), str(i.path)].filter(Boolean).join("  "),
			);
		case "Glob":
			return firstLine(str(i.pattern) ?? "");
		case "WebFetch":
			return firstLine(str(i.url) ?? "");
		case "WebSearch":
			return firstLine(str(i.query) ?? "");
		case "Task":
		case "Agent":
			return firstLine(str(i.description) ?? "");
		case "TodoWrite":
			return Array.isArray(i.todos) ? plural(i.todos.length, "item") : "";
	}
	const first = Object.values(i).find((v) => typeof v === "string");
	return firstLine((first as string | undefined) ?? "");
}

/** The line's own time: claude writes `timestamp` on messages, `written_at` on the rest. */
function timeOf(e: Obj): Timed {
	const at = Date.parse(str(e.timestamp) ?? str(e.written_at) ?? "");
	return Number.isNaN(at) ? {} : { at };
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((c) => isObj(c) && c.type === "text")
		.map((c) => str((c as Obj).text) ?? "")
		.join("\n");
}

function questionsOf(input: unknown): Question[] | undefined {
	const qs = isObj(input) ? input.questions : undefined;
	if (!Array.isArray(qs) || qs.length === 0) return undefined;
	const out: Question[] = [];
	for (const q of qs) {
		if (!isObj(q) || !str(q.question) || !Array.isArray(q.options))
			return undefined;
		const options = q.options
			.filter(isObj)
			.filter((o) => str(o.label))
			.map((o) => ({
				label: o.label as string,
				description: str(o.description),
			}));
		out.push({
			question: q.question as string,
			header: str(q.header),
			multiSelect: q.multiSelect === true,
			options,
		});
	}
	return out;
}

/** The lines claude writes when a turn is interrupted. */
const INTERRUPTED = new Set([
	"[Request interrupted by user]",
	"[Request interrupted by user for tool use]",
]);

/** A tool_result block, with its line's tool_use_result when that is surely its own. */
interface ToolAnswer {
	block: Obj;
	toolResult: unknown;
}

/**
 * The loaded part of a chat: one unbroken run of events, which grows at its
 * end (`add`) and, for a chat opened at its newest part (`open`), at its
 * start (`prepend`).
 */
export class Transcript {
	/** In order; a question from before the loaded part (`open`) comes first. */
	readonly items: ChatItem[] = [];
	nextSeq = 0;
	/** The oldest event loaded; unset until `open` or `add`. */
	first?: number;
	/** A user message has no result yet. */
	busy = false;
	/** uuids of sent messages claude has started on (it can no longer take them back). */
	readonly read = new Set<string>();
	/** uuids of sent messages claude echoed (they show as user items now; read too). */
	readonly echoed = new Set<string>();
	/** The interrupt marker came; the turn's result says 已中斷. */
	#interrupted = false;
	readonly #tools = new Map<string, Extract<ChatItem, { kind: "tool" }>>();
	readonly #asks = new Map<string, AskItem>();
	/** Answers to tool calls older than the loaded part, by tool_use id. */
	#early = new Map<string, ToolAnswer>();
	/** Questions claude waited on when they came or on opening; not those of older parts. */
	#waiting: AskItem[] = [];
	/** A compact boundary came; its summary (a synthetic user line) is next. */
	#compacted = false;

	/** The question claude is waiting on, if any (newest unanswered). */
	pendingAsk(): AskItem | undefined {
		return this.#waiting.findLast((a) => !a.outcome);
	}

	/** Start with the newest page of the chat (`before: "end"`). */
	open(h: SessionHistory) {
		this.first = this.nextSeq = h.events[0]?.seq ?? h.nextSeq;
		for (const { seq, event } of h.open?.asks ?? [])
			if (isObj(event)) this.#apply(seq, event);
		this.busy = h.open?.busy ?? false;
		for (const e of h.events) this.add(e.seq, e.event);
	}

	/**
	 * Put the page just before the loaded part in front of it. Returns how many
	 * of the first `items` to look at: the new ones, and among them the
	 * questions that were there already.
	 */
	prepend(events: SessionHistory["events"]): number {
		const older = new Transcript();
		older.first = older.nextSeq = events[0]?.seq ?? 0;
		for (const e of events) older.add(e.seq, e.event);
		for (const [id, a] of this.#early)
			if (!older.#settle(id, a)) older.#early.set(id, a);
		this.#early = older.#early;
		for (const [id, tool] of older.#tools) this.#tools.set(id, tool);
		for (const [id, ask] of older.#asks)
			if (!this.#asks.has(id)) this.#asks.set(id, ask);
		for (const u of older.read) this.read.add(u);
		for (const u of older.echoed) this.echoed.add(u);
		// The questions whose own place was not loaded.
		const start = this.first ?? 0;
		const ahead = this.items.filter((it) => it.seq < start);
		const shown = new Map(ahead.map((it) => [it.seq, it]));
		const { first } = older;
		const front = [
			...ahead.filter((it) => it.seq < first),
			...older.items.map((it) => shown.get(it.seq) ?? it),
		];
		this.items.splice(0, ahead.length, ...front);
		this.first = first;
		return front.length;
	}

	/** Apply event `seq`. Only the next seq is applied; older is a dup, newer is a gap to fill from history. */
	add(seq: number, event: unknown): AddResult {
		if (seq < this.nextSeq) return "dup";
		if (seq > this.nextSeq) return "gap";
		this.first ??= seq;
		this.nextSeq = seq + 1;
		if (isObj(event)) this.#apply(seq, event);
		return "added";
	}

	#push(item: ChatItem) {
		this.items.push(item);
	}

	/** Give a tool call and its question their answer; false: the call is not loaded. */
	#settle(id: string, { block, toolResult }: ToolAnswer): boolean {
		const isError = block.is_error === true;
		const text = cut(textOf(block.content), 300);
		const ask = this.#asks.get(id);
		if (ask) ask.outcome = { ok: !isError, text };
		const tool = this.#tools.get(id);
		if (!tool) return false;
		const images = imagesOf(block.content);
		tool.result = { isError, preview: text, ...(images && { images }) };
		if (tool.diff) tool.diff = settledDiff(tool.diff, isError, toolResult);
		return true;
	}

	#apply(seq: number, e: Obj) {
		const msg = isObj(e.message) ? e.message : undefined;
		// The summary is the first message after a compact boundary; system
		// and status lines in between do not end the wait for it.
		const compacted = this.#compacted;
		if (e.type === "user" || e.type === "assistant" || e.type === "result")
			this.#compacted = false;
		switch (e.type) {
			case "system": {
				if (e.subtype === "init") {
					this.#push({
						kind: "init",
						seq,
						model: str(e.model),
						cwd: str(e.cwd),
					});
					return;
				}
				const line = systemLine(e);
				if (line) this.#push({ kind: "system", seq, ...line });
				if (line?.event === "compact") this.#compacted = true;
				return;
			}
			case "user": {
				const content = msg?.content;
				const results = Array.isArray(content)
					? content.filter((c) => isObj(c) && c.type === "tool_result")
					: [];
				const text = textOf(content);
				// claude's own line; the owner's messages come back as replays.
				if (INTERRUPTED.has(text) && e.isReplay !== true) {
					this.#interrupted = true;
					if (!results.length) return;
				}
				if (results.length) {
					// tool_use_result is the line's, so it is only sure to be a
					// tool's own when the line answers one tool.
					const toolResult =
						results.length === 1 ? e.tool_use_result : undefined;
					for (const block of results as Obj[]) {
						const id = str(block.tool_use_id) ?? "";
						const answer = { block, toolResult };
						if (!this.#settle(id, answer) && this.first)
							this.#early.set(id, answer);
					}
					return;
				}
				// The compact summary is claude's, not the owner's.
				if (compacted && e.isSynthetic === true) return;
				// Mid-turn it is taken into the turn; else it starts one.
				const notice = taskNotice(e, text);
				if (notice) {
					this.#push({ kind: "system", seq, ...notice });
					this.busy = true;
					return;
				}
				// A turn that died after the marker, before its result, is over.
				this.#interrupted = false;
				// A scheduler fire's echo: its wake-up line is already shown.
				if (e.wakeup_source !== undefined) {
					this.busy = true;
					return;
				}
				const uuid = str(e.uuid);
				const images = imagesOf(content);
				this.#push({
					kind: "user",
					seq,
					text,
					...timeOf(e),
					...(uuid && { uuid }),
					...(images && { images }),
				});
				if (uuid) this.echoed.add(uuid);
				this.busy = true;
				return;
			}
			case "assistant": {
				const content = Array.isArray(msg?.content) ? msg.content : [];
				for (const c of content) {
					if (!isObj(c)) continue;
					if (c.type === "text" && str(c.text)?.trim())
						this.#push({
							kind: "assistant",
							seq,
							text: c.text as string,
							...timeOf(e),
						});
					else if (c.type === "tool_use") {
						const name = str(c.name) ?? "?";
						const diff = inputDiff(name, c.input);
						const tool = {
							kind: "tool" as const,
							seq,
							id: str(c.id) ?? "",
							name,
							summary: toolSummary(name, c.input),
							...timeOf(e),
							...(diff && { diff }),
						};
						this.#tools.set(tool.id, tool);
						// The question card stands in for it (see control_request).
						if (name !== "AskUserQuestion") this.#push(tool);
					}
				}
				return;
			}
			case "result": {
				const error = resultError(e);
				const item: ChatItem = {
					kind: "result",
					seq,
					ok: error === undefined,
					...timeOf(e),
				};
				if (error !== undefined) item.text = error;
				const costUsd = num(e.total_cost_usd);
				const durationMs = num(e.duration_ms);
				const turns = num(e.num_turns);
				if (costUsd !== undefined) item.costUsd = costUsd;
				if (durationMs !== undefined) item.durationMs = durationMs;
				if (turns !== undefined) item.turns = turns;
				if (this.#interrupted) item.interrupted = true;
				this.#interrupted = false;
				this.#push(item);
				this.busy = false;
				return;
			}
			case "command_lifecycle": {
				const uuid = str(e.command_uuid);
				if (!uuid || e.state === "queued" || e.state === "cancelled") return;
				this.read.add(uuid);
				// A message queued behind an interrupted turn runs by itself.
				if (e.state !== "started") return;
				this.busy = true;
				const wake = wakeupLine(e.wakeup_source);
				if (wake) this.#push({ kind: "system", seq, ...wake });
				return;
			}
			case "control_request": {
				const req = isObj(e.request) ? e.request : {};
				if (req.subtype !== "can_use_tool") return;
				const toolName = str(req.tool_name) ?? "?";
				const ask: AskItem = {
					kind: "ask",
					seq,
					requestId: str(e.request_id) ?? "",
					toolUseId: str(req.tool_use_id) ?? "",
					toolName,
					summary: toolSummary(toolName, req.input),
				};
				if (toolName === "AskUserQuestion") {
					const qs = questionsOf(req.input);
					if (qs) ask.questions = qs;
				}
				if (ask.toolUseId) this.#asks.set(ask.toolUseId, ask);
				this.#waiting.push(ask);
				this.#push(ask);
				return;
			}
			case "truncated": {
				const kb = Math.round((num(e.bytes) ?? 0) / 1024);
				this.#push({
					kind: "notice",
					seq,
					text: `(a ${str(e.originalType) ?? "?"} message was too big: ${kb} KB left out)`,
				});
				return;
			}
			case "raw":
				this.#push({ kind: "notice", seq, text: str(e.line) ?? "" });
				return;
		}
	}
}
