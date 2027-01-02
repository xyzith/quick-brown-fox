import { CONFLICT_AUTH_TYPE } from "./authorization.ts";
import {
	agentRunsTicket,
	agentsFor,
	graceWait,
	heldUntil,
	limitOf,
	mayFitThisWindow,
	type RunnerLimits,
	type RunnerState,
	resumesWork,
	sameAccountAs,
	startBlock,
	takesWork,
} from "./capacity.ts";
import type { AgentRef } from "./frames.ts";
import type { Repo } from "./repos.ts";
import type { RunnerId } from "./runner-id.ts";
import {
	PRIORITY_RANK,
	priorityOf,
	type TicketRow,
	unmetDependencies,
} from "./tickets.ts";

/**
 * Where ready tickets go by themselves, and which accounts wait for one
 * (FOX-204): the hub's scheduler decides by this and the ticket detail
 * explains by it.
 */

/** What the scheduler decides from. */
export interface Schedule {
	tickets: readonly TicketRow[];
	runner: (id: RunnerId, agent?: string) => RunnerState;
	repos: readonly Repo[];
	/** The owner's agent order (FOX-178). */
	order: readonly AgentRef[];
	limits: RunnerLimits;
	now: number;
	/** Default OFFLINE_GRACE_MS. */
	graceMs?: number;
}

/** A Claude account as RunnerState names it (undefined: not known, one group). */
type Account = RunnerState["account"];

const rank = (t: TicketRow) => PRIORITY_RANK[priorityOf(t)];

/**
 * The ready tickets whose prerequisites are all done, first the one to
 * start first: answered ones still holding their place (heldUntil, FOX-73),
 * then highest priority, then earliest approved.
 */
export function readyQueue(
	tickets: readonly TicketRow[],
	now: number,
): TicketRow[] {
	const held = (t: TicketRow) => (heldUntil(t, now) === undefined ? 1 : 0);
	return tickets
		.filter(
			(t) => t.status === "ready" && unmetDependencies(t, tickets).length === 0,
		)
		.sort(
			(a, b) =>
				held(a) - held(b) ||
				rank(a) - rank(b) ||
				(a.approvedAt ?? a.updatedAt).localeCompare(
					b.approvedAt ?? b.updatedAt,
				) ||
				a.id - b.id,
		);
}

/** An account kept for a ticket that waits for it (FOX-204). */
export interface Reservation {
	account: Account;
	ticket: TicketRow;
}

const isConflict = (t: TicketRow) =>
	t.authorization?.type === CONFLICT_AUTH_TYPE;

/**
 * Where ready ticket `t` goes now, if anywhere. One that ran on a runner
 * (ranOn) goes only there, and only if that one takes work (auto-start on,
 * quota open), runs fewer tickets than its limit and the 5-hour estimate
 * allows one more (startBlock, FOX-54); a 續工 (FOX-120) only needs auto-start,
 * room and no rejected window. One that ran nowhere goes down the
 * owner's agent order (FOX-178, across runners) to the first agent online
 * that can run it, takes new tickets (FOX-121) and passes both gates: its
 * machine has room (the runner's limit, shared by its agents) and its
 * account has quota (the gate and the estimate, shared by every agent of
 * the account, FOX-107). One stopped by a gate or paused (its own or its
 * runner's auto-start off) is passed over for the next. Not passed over: a
 * runner that went offline less than `graceMs` ago (graceWait, FOX-56: a
 * restart or a short drop), or one that said hello but not yet its status.
 * A ticket that ran with an agent goes only to that one.
 *
 * `kept`: what the tickets before it in readyQueue reserved; an account in
 * there for a higher priority is passed over too (keptFrom). If `t` goes
 * nowhere, the account it waits for is added: the first that only the
 * estimate keeps from it and that may still take it before the window
 * resets. A conflict return (#35) reserves none.
 */
export function targetOf(
	t: TicketRow,
	s: Schedule,
	kept: Reservation[] = [],
): AgentRef | undefined {
	const { tickets, runner, repos, order, limits, now } = s;
	if (graceWait(t, runner, repos, order, now, s.graceMs)) return undefined;
	// Accounts not for it: their agents are passed over, others' not.
	const closed = new Set<Account>(keptFrom(t, kept).keys());
	let reserves: Reservation | undefined;
	for (const ref of agentsFor(t, order)) {
		const { runner: id, agent } = ref;
		const r = runner(id, agent);
		if (
			!r.online ||
			!agentRunsTicket(ref, t, r, repos) ||
			closed.has(r.account)
		)
			continue;
		// Connected, its status still to come: it may well take it.
		if (r.autoStart === undefined) break;
		if (!r.autoStart) continue;
		if (!takesWork(r, now, t)) {
			closed.add(r.account);
			continue;
		}
		const b = startBlock(
			id,
			r.quota,
			limitOf(limits, id),
			tickets,
			now,
			t,
			sameAccountAs(runner, id, agent),
		);
		if (!b) return ref;
		if (b.kind === "full") continue;
		closed.add(r.account);
		if (b.kind === "estimate" && mayFitThisWindow(b))
			reserves ??= { account: r.account, ticket: t };
	}
	if (reserves && !isConflict(t)) kept.push(reserves);
	return undefined;
}

/**
 * The accounts in `kept` that ready ticket `t` may not use, each with the
 * (first) higher-priority ticket it is kept for. None for a 續工 (FOX-120; so
 * none for a ticket holding its place, FOX-73) or a conflict return (#35).
 */
function keptFrom(
	t: TicketRow,
	kept: readonly Reservation[],
): Map<Account, TicketRow> {
	const out = new Map<Account, TicketRow>();
	if (resumesWork(t) || isConflict(t)) return out;
	for (const { account, ticket } of kept)
		if (rank(ticket) < rank(t) && !out.has(account)) out.set(account, ticket);
	return out;
}

/**
 * The accounts the scheduler keeps from ready ticket `t` (FOX-204), each
 * with the ticket it is kept for (keptFrom): at most one account per
 * higher-priority ticket (targetOf). A manual Start does not ask this.
 */
export function reservedFor(
	t: TicketRow,
	s: Schedule,
): Map<Account, TicketRow> {
	const kept: Reservation[] = [];
	for (const u of readyQueue(s.tickets, s.now))
		if (rank(u) < rank(t)) targetOf(u, s, kept);
	return keptFrom(t, kept);
}
