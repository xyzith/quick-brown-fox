import {
	CONFLICT_AUTH_TYPE,
	handlesRepo,
	limitOf,
	type RunnerId,
	type RunnerLimits,
	type RunnerState,
	repoOffText,
	sameAccountAs,
	startBlock,
	startBlockText,
	type Ticket,
	ticketRef,
} from "@fox/shared";
import { TicketError } from "./tickets.ts";

/** How long a start let through may take to report op `start`. */
export const START_HOLD_MS = 10 * 60_000;

export interface StartGateOptions {
	tickets: () => readonly Ticket[];
	runner: (id: RunnerId, agent?: string) => RunnerState;
	limits: () => RunnerLimits;
	holdMs?: number;
	now?: () => number;
}

/**
 * The hub's check on every ticket start (FOX-54). A runner asks with
 * op `start.check` before it spends the grant or makes a session: refused
 * when that runner runs as many tickets as its limit, its quota gate is
 * shut by use, or the 5-hour estimate says no (startBlock). Let through,
 * the ticket holds a place on that runner (it counts as running there, for
 * the scheduler and every other check, and no other runner may start it)
 * until its op `start`, a `refuse`, `start.release`, the ticket leaving
 * ready or START_HOLD_MS (kept through a disconnect: that runner may still
 * be making the session). A conflict
 * return (#35: the ticket holds a conflict grant) is never refused (its
 * grant lives only in its runner's memory) but holds a place too.
 * op `start` is never refused: its session already runs.
 */
export class StartGate {
	readonly #o: StartGateOptions;
	readonly #holds = new Map<
		number,
		{ runner: RunnerId; agent?: string; until: number }
	>();

	constructor(o: StartGateOptions) {
		this.#o = o;
	}

	#now() {
		return (this.#o.now ?? Date.now)();
	}

	/** Drops holds that expired or whose ticket (in `list`) left ready. */
	#prune(list: readonly Ticket[]) {
		const now = this.#now();
		const status = new Map(list.map((t) => [t.id, t.status]));
		for (const [id, h] of this.#holds) {
			const st = status.get(id);
			if (h.until <= now || (st !== undefined && st !== "ready"))
				this.#holds.delete(id);
		}
	}

	/** `list` with each held ticket counted as running on its runner (and agent, FOX-177). */
	withHolds(list: readonly Ticket[]): readonly Ticket[] {
		this.#prune(list);
		if (!this.#holds.size) return list;
		return list.map((t) => {
			const h = this.#holds.get(t.id);
			if (!h) return t;
			const held: Ticket = { ...t, status: "running", ranOn: h.runner };
			if (h.agent) held.agent = h.agent;
			return held;
		});
	}

	#name(id: RunnerId): string {
		return this.#o.runner(id).name ?? id;
	}

	/** Why `id` may not start on `from` now (the hub's text), if it may not. */
	refusal(id: number, from: RunnerId, agent?: string): string | undefined {
		const list = this.#o.tickets();
		this.#prune(list);
		const t = list.find((x) => x.id === id);
		if (!t) return `Ticket ${ticketRef(id)} does not exist`;
		if (t.status !== "ready")
			return `ticket ${ticketRef(id)} is ${t.status}; approve it first`;
		// Reassigned (FOX-65): only its runner now.
		if (t.ranOn && t.ranOn !== from)
			return `Start refused: the ticket is on ${this.#name(t.ranOn)}`;
		// Another runner is starting it already (one start per ticket).
		const h = this.#holds.get(id);
		if (h && h.runner !== from)
			return `Start refused: ${this.#name(h.runner)} is starting this ticket`;
		if (t.authorization?.type === CONFLICT_AUTH_TYPE) return undefined;
		// The owner turned the repo off for it (FOX-149); one that ran there stays.
		if (!t.ranOn && !handlesRepo(this.#o.runner(from), t.repo))
			return `Start refused: ${repoOffText(this.#name(from), t.repo)}`;
		const others = this.withHolds(list.filter((x) => x.id !== id));
		const b = startBlock(
			from,
			this.#o.runner(from, agent).quota,
			limitOf(this.#o.limits(), from),
			others,
			this.#now(),
			t,
			sameAccountAs(this.#o.runner, from, agent),
		);
		return b && `Start refused: ${startBlockText(b, (id) => this.#name(id))}`;
	}

	/** op `start.check`: throws the refusal, else holds a place. */
	check(id: number, from: RunnerId, agent?: string) {
		const why = this.refusal(id, from, agent);
		if (why) throw new TicketError(why);
		this.#holds.set(id, {
			runner: from,
			...(agent && { agent }),
			until: this.#now() + (this.#o.holdMs ?? START_HOLD_MS),
		});
	}

	/**
	 * op `start` (the held place is now the running ticket; never refused,
	 * its session runs), a refuse, a release: the place is free. True if one
	 * was held.
	 */
	/** The owner reassigned ticket `id` (FOX-65): whoever held its place lets go. */
	drop(id: number) {
		this.#holds.delete(id);
	}

	release(id: number, from: RunnerId): boolean {
		// Only the runner holding it (another one's refuse moves the ticket
		// out of ready, which drops the hold anyway).
		return this.#holds.get(id)?.runner === from && this.#holds.delete(id);
	}
}
