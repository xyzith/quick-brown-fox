import type { SessionInfo } from "../../../shared/src/index.ts";
import type { Store } from "./repos.ts";

/** This device's read record: session id → what was last seen of it. */
export const READ_KEY = "fox.read";
/** The runners whose sessions the record has been seeded with (FOX-44). */
export const READ_RUNNERS_KEY = "fox.readRunners";

interface Seen {
	/** The session's doneAt when it was last seen. */
	doneAt?: string;
	/** The questions seen while it waited (several can be pending at once). */
	asks?: string[];
}

/** Why a session's row blinks: a question not seen yet, or a turn that ended unseen. */
export type Unread = "ask" | "done" | undefined;

/** What the list tag says a session is doing. */
export type SessionState =
	| "setup"
	| "waiting"
	| "busy"
	| "stopped"
	| "idle"
	| "ended";

/** The tag's text per state. */
export const STATE_LABELS: Record<SessionState, string> = {
	setup: "Setting up",
	waiting: "Needs answer",
	busy: "Running",
	stopped: "Stopped: error",
	idle: "Idle",
	ended: "Ended",
};

export function sessionState(s: SessionInfo): SessionState {
	if (s.setup) return "setup";
	if (s.waiting) return "waiting";
	if (s.busy) return "busy";
	if (s.stopped) return "stopped";
	return s.running ? "idle" : "ended";
}

/**
 * Read marks, kept per device in localStorage (never sent anywhere). Only
 * the session's own values are stored (doneAt, the askIds seen), never this device's
 * clock, so a phone and a desktop with different clocks agree.
 */
export class ReadMarks {
	#store: Store;
	#seen: Record<string, Seen> = {};
	/** No record on this device yet: the first list load seeds it. */
	#first = true;

	constructor(store: Store) {
		this.#store = store;
		this.load();
	}

	/** Again before each change, and when another tab of this device saved. */
	load() {
		try {
			const v = JSON.parse(this.#store.get(READ_KEY) ?? "null");
			// Anything but a plain object is treated like a first open.
			if (v && typeof v === "object" && !Array.isArray(v)) {
				this.#seen = v;
				this.#first = false;
			}
		} catch {}
	}

	/**
	 * After each list load. With no record yet (a device's first open),
	 * every session listed counts as seen; so do the sessions of a runner
	 * listed for the first time (`answered`: the runners whose lists are in
	 * `sessions`, FOX-44). Later, sessions gone are forgotten, only when
	 * the list is `complete` (every runner answered) and not empty (a runner
	 * that cannot read its dir).
	 */
	sync(
		sessions: SessionInfo[],
		o: { answered?: string[]; complete?: boolean } = {},
	) {
		this.load();
		let changed = this.#first;
		const seeded = this.#runners();
		const fresh = (o.answered ?? []).filter((r) => !seeded.includes(r));
		if (this.#first) {
			this.#first = false;
			for (const s of sessions) this.#seen[s.sessionId] = seenOf(s, {});
		} else {
			for (const s of sessions)
				if (s.runner && fresh.includes(s.runner)) {
					this.#seen[s.sessionId] = seenOf(s, this.#seen[s.sessionId] ?? {});
					changed = true;
				}
			if (sessions.length && o.complete !== false) {
				const ids = new Set(sessions.map((s) => s.sessionId));
				for (const id of Object.keys(this.#seen))
					if (!ids.has(id)) {
						delete this.#seen[id];
						changed = true;
					}
			}
		}
		if (fresh.length)
			this.#store.set(READ_RUNNERS_KEY, JSON.stringify([...seeded, ...fresh]));
		if (changed) this.#save();
	}

	/** Runners already seeded. */
	#runners(): string[] {
		try {
			const v = JSON.parse(this.#store.get(READ_RUNNERS_KEY) ?? "null");
			if (Array.isArray(v)) return v.filter((x) => typeof x === "string");
		} catch {}
		return [];
	}

	/**
	 * An ended session is never unread (FOX-93; one stopped by an error is not
	 * "ended", FOX-357), but its mark stays as it is:
	 * resumed and idle again, a turn not seen before it ended counts again.
	 */
	unread(s: SessionInfo): Unread {
		const u = this.#unseen(s);
		return u === "done" && sessionState(s) === "ended" ? undefined : u;
	}

	/**
	 * The owner sees this session now. Returns whether anything changed.
	 * An ended one is marked too: its last turn was seen, so it does not
	 * count once the session is resumed.
	 */
	mark(s: SessionInfo): boolean {
		this.load();
		if (!this.#unseen(s)) return false;
		this.#seen[s.sessionId] = seenOf(s, this.#seen[s.sessionId] ?? {});
		this.#save();
		return true;
	}

	/** What of `s` this device has not seen yet, whatever its state. */
	#unseen(s: SessionInfo): Unread {
		const seen = this.#seen[s.sessionId] ?? {};
		if (s.waiting && s.askId && !seen.asks?.includes(s.askId)) return "ask";
		const st = sessionState(s);
		if (
			(st === "idle" || st === "stopped" || st === "ended") &&
			s.doneAt &&
			s.doneAt > (seen.doneAt ?? "")
		)
			return "done";
		return undefined;
	}

	#save() {
		this.#store.set(READ_KEY, JSON.stringify(this.#seen));
	}
}

/** What is seen of `s` now: its doneAt and every question it waits on, plus a few seen before. */
function seenOf(s: SessionInfo, before: Seen): Seen {
	const now = s.asks ?? (s.askId ? [s.askId] : []);
	const asks = [...(before.asks ?? []).filter((a) => !now.includes(a)), ...now];
	return { doneAt: s.doneAt, asks: asks.slice(-Math.max(8, now.length)) };
}
