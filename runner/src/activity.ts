import type { SessionActivity } from "@fox/shared";

type Kind = SessionActivity["kind"];
type Raw = Record<string, unknown>;

const blocksOf = (e: Raw): Raw[] => {
	const content = (e.message as Raw | undefined)?.content;
	return Array.isArray(content) ? (content as Raw[]) : [];
};

/** Each turn opens with system/init (also one claude starts by itself). */
export function startsTurn(e: unknown): boolean {
	const o = e as { type?: unknown; subtype?: unknown } | null;
	return o?.type === "system" && o.subtype === "init";
}

/**
 * Stretch numbers, unique across every session and runner run (they start
 * at the clock), so a page never mistakes a new stretch for one it saw.
 */
let lastStretch = Date.now();

/** A message claude took off its queue (also one queued behind an interrupted turn). */
export function startsCommand(e: unknown): boolean {
	const o = e as { type?: unknown; state?: unknown } | null;
	return o?.type === "command_lifecycle" && o.state === "started";
}

/** The uuid of a message that is no longer queued: claude began on it, or it was taken back. */
export function leftQueue(e: unknown): string | undefined {
	const o = e as { type?: unknown; state?: unknown; command_uuid?: unknown };
	return o?.type === "command_lifecycle" &&
		o.state !== "queued" &&
		typeof o.command_uuid === "string"
		? o.command_uuid
		: undefined;
}

/** task_updated statuses that do not end a task (completed, failed, killed, stopped do). */
const RUNNING = new Set(["running", "pending"]);

/**
 * What claude is doing, read from its stream-json stdout (FOX-9):
 * system/init opens a turn (thinking), a thinking block is thinking, a
 * tool_use without its tool_result is that tool, a text block is the
 * reply, result ends the turn. Lines a subagent writes (they carry
 * parent_tool_use_id) change nothing: the main turn still runs its Agent
 * tool. Nothing counts outside a turn. system/thinking_tokens is ignored:
 * system lines carry no parent_tool_use_id, so a background subagent's
 * would flip the main turn to thinking (its own thinking blocks say it).
 *
 * Background tasks: the latest background_tasks_changed list, plus every
 * backgrounded task_started (not a subagent's own), less those a
 * task_notification or a final task_updated ended. A foreground Bash that
 * claude moves to the background only shows up in the list.
 */
export class ActivityTracker {
	#kind: Kind | undefined;
	/** When this stretch began (ms, the caller's clock). */
	#since = 0;
	#stretch = 0;
	/** Tool calls without their result yet, by tool_use id, in order. */
	readonly #tools = new Map<string, string>();
	readonly #background = new Set<string>();
	/** Tasks a subagent started: never shown, even when a list names one. */
	readonly #subagents = new Set<string>();
	/** The latest background_tasks_changed list as claude gave it. */
	readonly #listed = new Set<string>();

	/** Feeds one stdout event; true when what list() shows changed. */
	push(event: unknown, at: number): boolean {
		const before = this.#key();
		this.#apply((event ?? {}) as Raw, at);
		return this.#key() !== before;
	}

	/** At `now` (same clock as push). */
	activity(now: number): SessionActivity | undefined {
		if (!this.#kind) return undefined;
		const at = {
			stretch: this.#stretch,
			elapsedMs: Math.max(0, now - this.#since),
		};
		if (this.#kind !== "tool") return { kind: this.#kind, ...at };
		const [tool = ""] = this.#tools.values();
		return { kind: "tool", tool, tools: this.#tools.size, ...at };
	}

	/** Shown as 背景任務（N）: not a subagent's own. */
	get backgroundTasks(): number {
		return this.#background.size;
	}

	/** Every task claude may still run, a subagent's too (the restart gate waits for them). */
	get anyTasks(): boolean {
		return this.#background.size > 0 || this.#listed.size > 0;
	}

	#key(): string {
		const [tool] = this.#tools.values();
		return `${this.#kind}|${tool}|${this.#tools.size}|${this.#background.size}`;
	}

	#enter(kind: Kind | undefined, at: number) {
		if (kind !== this.#kind) {
			this.#since = at;
			this.#stretch = ++lastStretch;
		}
		this.#kind = kind;
	}

	#apply(e: Raw, at: number) {
		if (e.type === "result") {
			this.#tools.clear();
			return this.#enter(undefined, at);
		}
		if (startsTurn(e) || (startsCommand(e) && !this.#kind)) {
			this.#tools.clear();
			return this.#enter("thinking", at);
		}
		if (e.type === "system") return this.#tasks(e);
		if (e.parent_tool_use_id) return;
		if (!this.#kind) return;
		if (e.type === "assistant")
			for (const b of blocksOf(e)) {
				if (b.type === "tool_use" && typeof b.id === "string") {
					this.#tools.set(b.id, typeof b.name === "string" ? b.name : "");
					this.#enter("tool", at);
				} else if (!this.#tools.size) {
					if (b.type === "text") this.#enter("replying", at);
					else if (b.type === "thinking") this.#enter("thinking", at);
				}
			}
		else if (e.type === "user") {
			let answered = false;
			for (const b of blocksOf(e))
				if (b.type === "tool_result" && typeof b.tool_use_id === "string")
					answered = this.#tools.delete(b.tool_use_id) || answered;
			if (answered) this.#enter(this.#tools.size ? "tool" : "thinking", at);
		}
	}

	#ended(id: string) {
		this.#background.delete(id);
		this.#subagents.delete(id);
		this.#listed.delete(id);
	}

	#tasks(e: Raw) {
		const id = typeof e.task_id === "string" ? e.task_id : "";
		switch (e.subtype) {
			case "background_tasks_changed":
				if (!Array.isArray(e.tasks)) return;
				this.#background.clear();
				this.#listed.clear();
				for (const t of e.tasks as Raw[]) {
					if (typeof t?.task_id !== "string") continue;
					this.#listed.add(t.task_id);
					if (!this.#subagents.has(t.task_id)) this.#background.add(t.task_id);
				}
				return;
			case "task_started":
				if (!id) return;
				if (e.owned_by_subagent === true) {
					this.#subagents.add(id);
					this.#background.delete(id);
				} else if (e.is_backgrounded === true) this.#background.add(id);
				return;
			case "task_notification":
				return this.#ended(id);
			case "task_updated": {
				const status = (e.patch as Raw | undefined)?.status;
				if (typeof status === "string" && !RUNNING.has(status)) this.#ended(id);
				return;
			}
		}
	}
}
