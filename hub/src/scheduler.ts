import {
	type AgentRef,
	agentRunsTicket,
	limitOf,
	OFFLINE_GRACE_MS,
	RERUN_MS,
	type Repo,
	type Reservation,
	type RunnerId,
	type RunnerLimits,
	type RunnerState,
	readyQueue,
	reservedFor,
	resumesWork,
	type StartTicketFrame,
	sameAccountAs,
	startBlock,
	type Ticket,
	takesWork,
	targetOf,
	ticketRef,
} from "@fox/shared";
import { listRepos, type RepoSource } from "./repos.ts";

/**
 * The ticket to start now and the runner for it, if any: the first ready
 * ticket whose runner can take it (see targetOf: the owner's agent order, each
 * runner's limit and the quota estimate), answered ones still holding
 * their place first (heldUntil, FOX-73), then highest priority first and
 * earliest-approved first within a priority, skipping tickets whose
 * prerequisites are not all done. A ticket waiting for its full or paused
 * runner does not hold up later ones bound for another; one waiting for the
 * estimate alone keeps that account from lower priorities (FOX-204). A ready
 * ticket without an authorization (from before they existed) is still offered:
 * the runner refuses it and it goes blocked for re-approval. A ready
 * ticket holding a conflict grant (#35) goes to the runner it ran on, like
 * any ticket with ranOn (FOX-68: whichever it is): its 驗收 there holds the
 * grant and starts it (the offer changes nothing then); a runner without
 * that hold (restarted) refuses it once it takes work.
 */
export function nextTicket(
	tickets: readonly Ticket[],
	runner: (id: RunnerId, agent?: string) => RunnerState,
	repos: readonly Repo[] = [],
	now = Date.now(),
	order: readonly AgentRef[] = [],
	limits: RunnerLimits = {},
	graceMs = OFFLINE_GRACE_MS,
): ({ id: number } & AgentRef) | undefined {
	const schedule = { tickets, runner, repos, order, limits, now, graceMs };
	const kept: Reservation[] = [];
	for (const t of readyQueue(tickets, now)) {
		const to = targetOf(t, schedule, kept);
		if (to) return { id: t.id, ...to };
	}
	return undefined;
}

export interface SchedulerOptions {
	tickets: () => readonly Ticket[];
	runner: (id: RunnerId, agent?: string) => RunnerState;
	/** Sends to that runner; false if it is not there. */
	send: (to: RunnerId, f: StartTicketFrame) => boolean;
	/** The owner's agent order (Runner tab, FOX-178). Default none. */
	order?: () => readonly AgentRef[];
	/** Tickets each runner may run at once (Runner tab). Default DEFAULT_RUNNER_LIMIT each. */
	limits?: () => RunnerLimits;
	/** The repo list (ticket repos by name), read on each run. Default empty. */
	repos?: RepoSource;
	/**
	 * Re-evaluate this often too (FOX-77): a quota reset, a grace end, a pin's
	 * retry or a held place ending changes the answer by time alone. Default RERUN_MS.
	 */
	intervalMs?: number;
	/** See OFFLINE_GRACE_MS (tests shorten it). */
	graceMs?: number;
	/** Ask again for the same ticket after this long without a change. Default 60s. */
	retryMs?: number;
	now?: () => number;
	log?: (m: string) => void;
}

/**
 * Decides when and on which runner the next ticket starts, never what it
 * runs: the runner checks the owner's authorization and its own auto-start
 * switch. Call evaluate() on runner connect/status and on every ticket
 * change; start() also runs it every RERUN_MS, which is all that sees a
 * change by time alone (a quota reset, a grace, pin or hold ending).
 */
export class Scheduler {
	readonly #o: SchedulerOptions;
	#timer?: NodeJS.Timeout;
	#asked?: { id: number; runner: RunnerId; at: number };
	/**
	 * Tickets asked of a runner and not started yet: they stay with it
	 * (#46, never another runner once handed to one) while they are ready
	 * and it can run them, through a disconnect shorter than retryMs
	 * (`off` = when it was first seen offline); then ranOn takes over.
	 * Memory only: a hub restart forgets them.
	 */
	readonly #pins = new Map<
		number,
		{ runner: RunnerId; agent?: string; at: number; off?: number }
	>();

	constructor(o: SchedulerOptions) {
		this.#o = o;
	}

	/** Starts the periodic evaluate; it never holds the process open. */
	start() {
		this.#timer = setInterval(
			() => this.evaluate(),
			this.#o.intervalMs ?? RERUN_MS,
		);
		this.#timer.unref();
	}

	close() {
		clearInterval(this.#timer);
		this.#timer = undefined;
	}

	/**
	 * A runner came, went or reported: what it refused before may be fine
	 * now. Only an ask to that runner is forgotten (it may be asked again at
	 * once); a ticket stays pinned to the runner it was asked of.
	 */
	runnerChanged(id: RunnerId): number | undefined {
		if (this.#asked?.runner === id) this.#asked = undefined;
		return this.evaluate();
	}

	/**
	 * The owner reassigned ticket `id` (FOX-65): its pin and any ask for it
	 * go, so it goes to its new runner at once.
	 */
	forget(id: number) {
		this.#pins.delete(id);
		if (this.#asked?.id === id) this.#asked = undefined;
	}

	evaluate(): number | undefined {
		const now = (this.#o.now ?? Date.now)();
		const runner = this.#o.runner;
		const tickets = this.#o.tickets();
		const ready = new Map(
			tickets.filter((t) => t.status === "ready").map((t) => [t.id, t]),
		);
		const offSince = this.#dropPins(ready, tickets, runner, now);
		const a = this.#asked;
		// Asked once and that runner is still there, quiet, with the ticket
		// still ready: ask nobody (not again, and not a second runner).
		if (
			a &&
			now - a.at < (this.#o.retryMs ?? 60_000) &&
			this.#pins.get(a.id)?.runner === a.runner &&
			runner(a.runner).online
		)
			return undefined;
		// Its turn passed (started, refused, moved) or retryMs went by.
		this.#asked = undefined;
		// A runner asked to start one blinked off: it may still be starting
		// it, so nothing else starts anywhere until it is back or gone.
		if (offSince !== undefined) return undefined;
		// A pinned ticket goes only to its runner (and agent, FOX-177), as if
		// it had run there.
		const pinned = this.#pins.size
			? tickets.map((t) => {
					const pin = this.#pins.get(t.id);
					if (!pin || t.ranOn) return t;
					const p: Ticket = { ...t, ranOn: pin.runner };
					if (pin.agent) p.agent = pin.agent;
					return p;
				})
			: tickets;
		const next = nextTicket(
			pinned,
			runner,
			listRepos(this.#o.repos),
			now,
			this.#o.order?.(),
			this.#o.limits?.(),
			this.#o.graceMs,
		);
		if (!next) return undefined;
		const t = ready.get(next.id);
		const frame: StartTicketFrame = {
			t: "start",
			ticket: next.id,
			...(t && resumesWork(t) && { resume: true }),
			...(next.agent !== undefined && { agent: next.agent }),
		};
		if (!this.#o.send(next.runner, frame)) return undefined;
		this.#asked = { id: next.id, runner: next.runner, at: now };
		this.#pins.set(next.id, {
			runner: next.runner,
			...(next.agent !== undefined && { agent: next.agent }),
			at: now,
		});
		this.#o.log?.(
			`scheduler: asked runner ${next.runner} to start ticket ${ticketRef(next.id)}`,
		);
		return next.id;
	}

	/**
	 * A pin ends when its ticket leaves ready, its agent can no longer take
	 * it (self-check, repo; paused or stopped by a gate, FOX-126, FOX-178, or
	 * its account reserved for a higher priority, FOX-204: the next agent
	 * may) or its runner has been offline for retryMs (a blip while it starts
	 * the ticket must not hand it to another). Returns when the earliest kept
	 * pin's runner went offline within retryMs of being asked (it may still
	 * be starting it), if any did.
	 */
	#dropPins(
		ready: ReadonlyMap<number, Ticket>,
		tickets: readonly Ticket[],
		runner: (id: RunnerId, agent?: string) => RunnerState,
		now: number,
	): number | undefined {
		if (!this.#pins.size) return undefined;
		const repos = listRepos(this.#o.repos);
		const retryMs = this.#o.retryMs ?? 60_000;
		const limits = this.#o.limits?.() ?? {};
		const schedule = {
			tickets,
			runner,
			repos,
			order: this.#o.order?.() ?? [],
			limits,
			now,
			graceMs: this.#o.graceMs,
		};
		let first: number | undefined;
		for (const [id, pin] of this.#pins) {
			const t = ready.get(id);
			const r = runner(pin.runner, pin.agent);
			if (r.online) pin.off = undefined;
			else pin.off ??= now;
			if (
				!t ||
				(pin.off !== undefined && now - pin.off >= retryMs) ||
				(r.online &&
					(!agentRunsTicket(pin, t, r, repos) ||
						(r.autoStart !== undefined && !takesWork(r, now, t)) ||
						startBlock(
							pin.runner,
							r.quota,
							limitOf(limits, pin.runner),
							tickets,
							now,
							t,
							sameAccountAs(runner, pin.runner, pin.agent),
						) ||
						reservedFor(t, schedule).has(r.account)))
			)
				this.#pins.delete(id);
			else if (pin.off !== undefined && pin.off - pin.at < retryMs)
				first = Math.min(first ?? pin.off, pin.off);
		}
		return first;
	}
}
