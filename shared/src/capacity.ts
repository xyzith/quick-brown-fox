import { bookingUsd } from "./booking.ts";
import type {
	AgentRef,
	QuotaReport,
	QuotaWindow,
	RunnerEnv,
	RunnerStandby,
} from "./frames.ts";
import type { Repo } from "./repos.ts";
import { runnerProblem } from "./runner-env.ts";
import { isRunnerId, type RunnerId } from "./runner-id.ts";
import { kindOf, type TicketRow, waitsForTest } from "./tickets.ts";
import { resetText } from "./time-text.ts";

/**
 * Per-runner concurrency and the quota check every ticket start goes
 * through (FOX-54): the hub's scheduler, the hub's start check
 * and the ticket detail's 開工 all use these.
 *
 * A ticket goes to the first agent in the owner's order that can take it
 * (FOX-178); one that ran waits for its own. There is no
 * global cap: at most the sum of the limits run at once, and the 5-hour
 * estimate, made of the tickets' bookings (FOX-196), caps the total too.
 */

/** Tickets each runner may run at once, by runner id (FOX-106: any number of runners). */
export type RunnerLimits = Record<RunnerId, number>;

/** A runner's limit until the owner sets one (FOX-59: the same for all). */
export const DEFAULT_RUNNER_LIMIT = 1;
export const RUNNER_LIMIT_MIN = 1;
export const RUNNER_LIMIT_MAX = 5;

export const isRunnerLimit = (v: unknown): v is number =>
	Number.isInteger(v) &&
	(v as number) >= RUNNER_LIMIT_MIN &&
	(v as number) <= RUNNER_LIMIT_MAX;

/** That runner's limit in `limits` (the default for one never set). */
export const limitOf = (limits: RunnerLimits, id: RunnerId): number =>
	Object.hasOwn(limits, id) ? limits[id] : DEFAULT_RUNNER_LIMIT;

/** A map of runner ids to limits (some runners, or none). */
export function isRunnerLimits(v: unknown): v is RunnerLimits {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
	const e = Object.entries(v as Record<string, unknown>);
	return e.every(([id, n]) => isRunnerId(id) && isRunnerLimit(n));
}

/** A runner's retention until the owner sets one (FOX-108). */
export const DEFAULT_RETENTION_DAYS = 30;
/** The most days the card takes (about ten years). */
export const RETENTION_MAX_DAYS = 3650;

/** A whole number of days, 0 (never clean) up to RETENTION_MAX_DAYS. */
export function isRetentionDays(v: unknown): v is number {
	return (
		Number.isSafeInteger(v) &&
		(v as number) >= 0 &&
		(v as number) <= RETENTION_MAX_DAYS
	);
}

/**
 * What a runner is given (FOX-121), set by the owner on the Runner tab: ticket
 * sessions the scheduler hands out, and new chats (any session.create
 * without a ticket: 新對話, planners). Every one on until the owner turns
 * it off; a runner with `tickets` off still gets the tickets that ran on it
 * (ranOn), and its running ones go on.
 */
export interface RunnerCaps {
	tickets: boolean;
	chat: boolean;
	/** Test jobs (FOX-122) of `ticket test unit` / `e2e`, queued by the hub. */
	"test-unit": boolean;
	"test-e2e": boolean;
}

export const RUNNER_CAPS = [
	"tickets",
	"chat",
	"test-unit",
	"test-e2e",
] as const;

/** A runner's capabilities until the owner sets them: everything on. */
export const ALL_CAPS: Readonly<RunnerCaps> = {
	tickets: true,
	chat: true,
	"test-unit": true,
	"test-e2e": true,
};

/** Some of a runner's capabilities (what the owner changes at once). */
export function isRunnerCapsPatch(v: unknown): v is Partial<RunnerCaps> {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
	const e = Object.entries(v as Record<string, unknown>);
	return e.every(
		([k, on]) =>
			(RUNNER_CAPS as readonly string[]).includes(k) && typeof on === "boolean",
	);
}

/** Capabilities read from untrusted data: each one on unless it says false. */
export function capsOf(v: unknown): RunnerCaps {
	const c = (typeof v === "object" && v !== null ? v : {}) as Record<
		string,
		unknown
	>;
	return {
		tickets: c.tickets !== false,
		chat: c.chat !== false,
		"test-unit": c["test-unit"] !== false,
		"test-e2e": c["test-e2e"] !== false,
	};
}

/**
 * The share of the 5-hour window one ticket's work is taken to use while
 * its account's 5-hour total, or its booking, is not known (FOX-196).
 */
export const TICKET_QUOTA_SHARE = 0.2;

/**
 * Where an account's use stops new tickets (FOX-197): whole percents per
 * window, set by the owner in the runner's details and kept by the hub.
 */
export interface StopThresholds {
	five_hour: number;
	seven_day: number;
}

/** An account's thresholds until the owner sets them. */
export const DEFAULT_STOP_THRESHOLDS: Readonly<StopThresholds> = {
	five_hour: 80,
	seven_day: 90,
};
export const STOP_THRESHOLD_MIN = 1;
export const STOP_THRESHOLD_MAX = 100;

const isStopThreshold = (v: unknown): v is number =>
	Number.isInteger(v) &&
	(v as number) >= STOP_THRESHOLD_MIN &&
	(v as number) <= STOP_THRESHOLD_MAX;

export function isStopThresholds(v: unknown): v is StopThresholds {
	if (typeof v !== "object" || v === null) return false;
	const t = v as Record<string, unknown>;
	return isStopThreshold(t.five_hour) && isStopThreshold(t.seven_day);
}

/** The thresholds as shares (0..1), as windows report their use. */
export const thresholdShares = (
	t: Readonly<StopThresholds>,
): Record<keyof StopThresholds, number> => ({
	five_hour: t.five_hour / 100,
	seven_day: t.seven_day / 100,
});

/** DEFAULT_STOP_THRESHOLDS as shares. */
export const DEFAULT_QUOTA_THRESHOLDS = thresholdShares(
	DEFAULT_STOP_THRESHOLDS,
);

/** What the hub knows about a runner: the connection, and what it reported. */
export interface RunnerState {
	online: boolean;
	/** Its display name (the pairing record's), for messages. */
	name?: string;
	/** Revoked (FOX-106): offline for good; only a reassign moves its tickets. */
	revoked?: boolean;
	/** The owner's capabilities for it (FOX-121); absent = every one on. */
	caps?: RunnerCaps;
	/** The owner lets it take art tickets (FOX-176); absent = no. */
	art?: boolean;
	/** Repos the owner turned off for it (FOX-149); absent = it handles every one. */
	repoOff?: string[];
	/**
	 * The Claude account it is logged in to (FOX-107; offline: the last
	 * known): quota is per account, runners with none being one group.
	 */
	account?: string;
	/** From the runner's last status frame; undefined = not reported yet. */
	autoStart?: boolean;
	/** The runner's quota gate, from the same frame. */
	quota?: QuotaReport;
	/** The runner's self-check problems, from the same frame. */
	env?: RunnerEnv;
	/**
	 * Its agents' ids in add order (FOX-177; offline: the last known);
	 * absent = a runner that reports none (one login, as before agents).
	 */
	agents?: string[];
	/**
	 * Offline and paired: since when (hub clock, ms; the hub's start for a
	 * runner that has not connected since). Only the hub's scheduler sets it.
	 */
	offSince?: number;
}

/**
 * How long a runner earlier in the owner's order may be offline before a
 * ticket without ranOn goes on to the next one (FOX-56): a deploy restart
 * or a short drop is not a reason to hand work to the next runner.
 */
export const OFFLINE_GRACE_MS = 30 * 60_000;

/**
 * How often what changes by time alone is looked at again (FOX-77, FOX-81):
 * the scheduler's evaluate, the browsers' runner status, the 工單 tab's
 * quota, held-place and standby notes, the header's <fox-quota> and the
 * runner's due resumes and quota gate. No timer is set for a computed
 * moment, so such a change shows up to this long late.
 */
export const RERUN_MS = 30_000;

/**
 * How long a ticket its session blocked keeps its place on the runner it
 * ran on (FOX-73), from blocker.at: claude's prompt cache lives an hour, so
 * 解除卡點 within it resumes the session while its context is cached.
 */
export const HOLD_MS = 60 * 60_000;

/**
 * When the place ticket `t` holds ends, if it holds one now (FOX-73): its
 * session reported the blocker (ticket blocker or an irreversible
 * decision; a runner's refusal of the grant holds nothing), it has a
 * runner, and it is still blocked, or answered (ready) and neither started
 * (a start clears the blocker) nor handed in since, before blocker.at +
 * HOLD_MS. Only
 * from stored fields, so a restarted hub holds the same.
 */
export function heldUntil(t: TicketRow, now = Date.now()): number | undefined {
	if (t.status !== "blocked" && t.status !== "ready") return undefined;
	const b = sessionBlocker(t);
	if (!b) return undefined;
	const end = Date.parse(b.at) + HOLD_MS;
	return end > now ? end : undefined;
}

/**
 * The blocker ticket `t`'s session reported and the owner has not yet sent
 * it past (FOX-73): not a runner's refusal of the grant, the ticket has a
 * runner, nothing was handed in since (the session went on after its
 * blocker without a start, e.g. answered in its chat: back from review it
 * is not that blocker's any more) and no reassign since (FOX-65: the new
 * runner opens a new session).
 */
function sessionBlocker(t: TicketRow) {
	const b = t.blocker;
	if (!b || b.by === "runner" || !t.ranOn) return undefined;
	if (t.delivery && t.delivery.at >= b.at) return undefined;
	if (t.handover && t.handover.at >= b.at) return undefined;
	return b;
}

/**
 * Ticket `t` is a 續工 (FOX-120): it ran (ranOn), its session blocked, and the
 * owner answered it back to ready (解除卡點) without a start since. It
 * starts past a use block and the estimate; only its runner's limit and a
 * rejected window (`rejectedUntil`) hold it.
 */
export const resumesWork = (t: TicketRow): boolean =>
	t.status === "ready" && !!sessionBlocker(t);

/**
 * Claude refuses turns now (a window `rejected`, FOX-120): until when (as
 * the gate says; Infinity when it gives no reset), if it does.
 */
export function rejectedUntil(
	q: QuotaReport | undefined,
	now = Date.now(),
): number | undefined {
	if (q?.rejectedUntil !== undefined && q.rejectedUntil > now)
		return q.rejectedUntil;
	// A runner from before FOX-120 names it only as the gate's reason.
	if (q?.reason === "rejected" && !quotaOk(q, now))
		return q.resetsAt ?? Infinity;
	return undefined;
}

/** When the first place a ticket in `list` holds ends (FOX-73), if any. */
export function firstHoldEnd(
	list: readonly TicketRow[],
	now = Date.now(),
): number | undefined {
	const ends = list
		.map((t) => heldUntil(t, now))
		.filter((at): at is number => at !== undefined);
	return ends.length ? Math.min(...ends) : undefined;
}

/**
 * A running ticket that holds no slot on its runner, shown as Pending
 * (FOX-170): today only one whose test job waits (FOX-161, `waitsForTest`).
 * The list, the detail and the header use this, `runningOn` its
 * complement.
 */
export const isPending = (t: TicketRow): boolean => waitsForTest(t);

/** The tickets running on that runner, not counting the pending ones (`isPending`). */
export function runningOn(
	tickets: readonly TicketRow[],
	id: RunnerId,
): TicketRow[] {
	return tickets.filter(
		(t) => t.status === "running" && t.ranOn === id && !isPending(t),
	);
}

/** The pending tickets on that runner (`isPending`, FOX-170). */
export function pendingOn(
	tickets: readonly TicketRow[],
	id: RunnerId,
): TicketRow[] {
	return tickets.filter((t) => t.ranOn === id && isPending(t));
}

/**
 * That runner may be given a ticket that ran nowhere (FOX-121: the owner
 * did not turn its tickets off). A ticket with ranOn goes to its runner
 * whatever this says.
 */
export const takesNewTickets = (r: RunnerState): boolean =>
	r.caps?.tickets !== false;

/**
 * takesNewTickets for this ticket: art tickets have a switch of their own,
 * whatever the other one says (FOX-176).
 */
export const takesTicket = (r: RunnerState, t: TicketRow): boolean =>
	kindOf(t) === "art" ? r.art === true : takesNewTickets(r);

const takesAnyTicket = (r: RunnerState): boolean =>
	takesNewTickets(r) || r.art === true;

/**
 * That runner could run this ticket at all, auto-start and quota aside:
 * its self-check passed for claude and for the ticket's repo (`env.repos`
 * is keyed by the ticket's repo: a listed name, or an off-list path the
 * runner found it does not have), and, for a ticket that ran nowhere, it
 * takes tickets of its kind (FOX-121, FOX-176).
 */
export function runsTicket(
	// Every runner alike (FOX-68: conflict returns too), and the env keys
	// name the ticket's repo (FOX-59); both kept so the callers stay as they
	// are.
	_id: RunnerId,
	t: TicketRow,
	r: RunnerState,
	_repos: readonly Repo[],
): boolean {
	if (runnerProblem(r.env)) return false;
	if (!t.ranOn && !takesTicket(r, t)) return false;
	// A ticket that ran there keeps waiting for it (FOX-149).
	if (!t.ranOn && !handlesRepo(r, t.repo)) return false;
	return !r.env?.repos?.[t.repo];
}

/**
 * runsTicket for one agent (FOX-178). A ticket reassigned to the runner
 * (FOX-65) is bound to no agent yet: only an agent the owner lets take
 * tickets. One that ran there keeps going to its own (FOX-121).
 */
export const agentRunsTicket = (
	{ runner, agent }: AgentRef,
	t: TicketRow,
	r: RunnerState,
	repos: readonly Repo[],
): boolean =>
	runsTicket(runner, t, r, repos) &&
	!(agent !== undefined && !t.agent && t.handover && !takesTicket(r, t));

/** The owner has not turned that repo off for the runner (FOX-149). */
export function handlesRepo(
	r: { repoOff?: readonly string[] },
	repo: string,
): boolean {
	return !r.repoOff?.includes(repo);
}

/** Why a runner refuses work on a repo it does not handle (FOX-149). */
export function repoOffText(name: string, repo: string): string {
	return `${name} does not handle ${repo}`;
}

/**
 * The agents ticket `t` may go to, first the one to try first: every one in
 * the owner's order, or for one that ran (ranOn) its agent only (none stored:
 * any of its runner's).
 */
export function agentsFor(
	t: TicketRow,
	order: readonly AgentRef[],
): readonly AgentRef[] {
	const id = t.ranOn;
	if (!id) return order;
	if (t.agent) return [{ runner: id, agent: t.agent }];
	const own = order.filter((a) => a.runner === id);
	return own.length ? own : [{ runner: id }];
}

/**
 * Online with auto-start on and quota open: the scheduler may hand it work
 * (ticket `t`, given: a 續工 past a shut gate too, FOX-120; startBlock
 * still holds it for a rejected window).
 */
export function takesWork(
	r: RunnerState,
	now = Date.now(),
	t?: TicketRow,
): boolean {
	return (
		r.online &&
		r.autoStart === true &&
		(quotaOk(r.quota, now) || (t !== undefined && resumesWork(t)))
	);
}

/** When that runner's offline grace ends (undefined: online, or not paired). */
export const graceEnd = (r: RunnerState, graceMs = OFFLINE_GRACE_MS) =>
	r.online || r.offSince === undefined ? undefined : r.offSince + graceMs;

/** Offline for less than `graceMs` (and paired). */
const inGrace = (r: RunnerState, now: number, graceMs: number) =>
	(graceEnd(r, graceMs) ?? -Infinity) > now;

/**
 * The runner a ticket without ranOn waits for (FOX-56), if any: going
 * down the owner's agent order (FOX-178), one offline for less than `graceMs`
 * (paired, and able to run it as far as is known) before any online one that
 * can run it. A paused one (auto-start off) is passed over. The ticket goes
 * nowhere meanwhile.
 */
export function graceWait(
	t: TicketRow,
	runner: (id: RunnerId, agent?: string) => RunnerState,
	repos: readonly Repo[] = [],
	order: readonly AgentRef[],
	now = Date.now(),
	graceMs = OFFLINE_GRACE_MS,
): RunnerId | undefined {
	if (t.ranOn) return undefined;
	for (const { runner: id, agent } of order) {
		const r = runner(id, agent);
		if (r.autoStart === false || !runsTicket(id, t, r, repos)) continue;
		if (r.online) return undefined;
		if (inGrace(r, now, graceMs)) return id;
	}
	return undefined;
}

/**
 * What runner `id` waits for while it is online (FOX-56): the first runner
 * before its first agent in the order (FOX-178) that is offline within its
 * grace (paired), unless one before that is online, and unless `id` would
 * take nothing when the grace ends (takesWork, and claude there). For the
 * 工單 tab's line of it.
 */
export function standbyFor(
	id: RunnerId,
	runner: (id: RunnerId, agent?: string) => RunnerState,
	order: readonly AgentRef[],
	now = Date.now(),
	graceMs = OFFLINE_GRACE_MS,
): RunnerStandby | undefined {
	const me = runner(id);
	// It would take nothing when the grace ends: promise nothing.
	if (!takesWork(me, now) || runnerProblem(me.env) || !takesAnyTicket(me))
		return undefined;
	for (const { runner: other, agent } of order) {
		const r = runner(other, agent);
		// One that takes no new ticket, or is paused, is not waited for (FOX-121).
		if (!takesAnyTicket(r) || r.autoStart === false) continue;
		if (other === id || r.online) return undefined;
		if (inGrace(r, now, graceMs))
			return { for: other, offMs: now - (r.offSince as number), graceMs };
	}
	return undefined;
}

/**
 * The account's windows (FOX-56: runners may share one Claude account):
 * per window name, of the values not past their resetsAt, the latest window
 * (latest resetsAt) and within one window the highest use (use only grows
 * within a window; reports carry no time of their own).
 */
export function latestWindows(
	reports: readonly (QuotaReport | undefined)[],
	now = Date.now(),
): Record<string, QuotaWindow> {
	const out: Record<string, QuotaWindow> = {};
	for (const q of reports)
		for (const [name, w] of Object.entries(q?.windows ?? {})) {
			if (w.resetsAt <= now) continue;
			const cur = out[name];
			if (
				!cur ||
				w.resetsAt > cur.resetsAt ||
				(w.resetsAt === cur.resetsAt && w.utilization > cur.utilization)
			)
				out[name] = { ...w };
		}
	return out;
}

/**
 * A runner's gate as the hub judges it (FOX-56, FOX-197): the account's
 * latest windows (every runner's last report, latestWindows) and this
 * runner's own against the account's `thresholds` (shares), a window any
 * of them saw rejected, and this runner's own pending resume. The own
 * windows count too since the runner's gate judges by them, so the hub
 * never sends a ticket that gate would drop. The report's own verdict on
 * its use is not read: it may come from thresholds set since. A use block
 * wins over a resume, as the runner's own gate reports it; `windows`
 * becomes the account's, so the 5-hour estimate uses them too, with
 * `fiveHourTotal` (USD, FOX-196) to turn bookings into shares.
 */
export function accountQuota(
	own: QuotaReport | undefined,
	reports: readonly (QuotaReport | undefined)[],
	thresholds: Record<string, number>,
	now = Date.now(),
	fiveHourTotal?: number,
): QuotaReport | undefined {
	const windows = latestWindows(reports, now);
	if (!own && !Object.keys(windows).length) return undefined;
	let until: number | undefined;
	let reason: string | undefined;
	const block = (at: number, why: string | undefined) => {
		if (until === undefined || at > until) {
			until = at;
			reason = why;
		}
	};
	// One account: a rejection any runner saw holds every one (FOX-120); one
	// with no known end holds only the runner that saw it.
	const ownRejected = rejectedUntil(own, now);
	const rejected = reports
		.map((q) => rejectedUntil(q, now))
		.concat(ownRejected)
		.filter((at): at is number => at !== undefined && at !== Infinity);
	for (const at of rejected) block(at, "rejected");
	if (ownRejected === Infinity) block(Infinity, "rejected");
	for (const w of [windows, latestWindows([own], now)])
		for (const [name, { utilization, resetsAt }] of Object.entries(w)) {
			const limit = thresholds[name];
			if (limit !== undefined && utilization >= limit) block(resetsAt, name);
		}
	// Only a pending resume of its own left: that is what shuts it.
	if (until === undefined && own?.reason === "resume" && !quotaOk(own, now))
		block(own.resetsAt ?? Infinity, own.reason);
	return {
		ok: until === undefined,
		...(until !== undefined && until !== Infinity && { resetsAt: until }),
		...(until !== undefined && reason !== undefined && { reason }),
		thresholds,
		...(fiveHourTotal !== undefined && { fiveHourTotal }),
		...(Object.keys(windows).length && { windows }),
		...(rejected.length && { rejectedUntil: Math.max(...rejected) }),
	};
}

/**
 * Runners on the same Claude account as `id` (FOX-107; no account = one
 * group); with agents (FOX-177) the account of that runner's agent.
 */
export const sameAccountAs =
	(
		runner: (id: RunnerId, agent?: string) => RunnerState,
		id: RunnerId,
		agent?: string,
	) =>
	(other: RunnerId, otherAgent?: string): boolean =>
		runner(other, otherAgent).account === runner(id, agent).account;

/** Why a ticket may not start on a runner now. */
export type StartBlock =
	/**
	 * The runner already runs as many tickets as its limit; `running`
	 * includes the tickets holding a place there (FOX-73), also in `held`.
	 */
	| {
			kind: "full";
			runner: RunnerId;
			running: number[];
			held: number[];
			limit: number;
	  }
	/** Its quota gate is shut by use (a window over its threshold, or rejected). */
	| { kind: "quota"; runner: RunnerId; resetsAt?: number }
	/** 5h use now plus what running tickets still reserve and this one needs reaches the threshold (all shares). */
	| {
			kind: "estimate";
			runner: RunnerId;
			utilization: number;
			running: number;
			reserved: number;
			needed: number;
			threshold: number;
	  };

/**
 * The runner's quota gate as reported is open: a pause ends at its
 * resetsAt even if the runner has not said so yet.
 */
export function quotaOk(q: QuotaReport | undefined, now = Date.now()): boolean {
	if (!q || q.ok) return true;
	return q.resetsAt !== undefined && now >= q.resetsAt;
}

/**
 * The gate is shut by use, not only because a session waits to be resumed
 * (the runner names a use reason whenever one blocks).
 */
const usageShut = (q: QuotaReport | undefined, now: number) =>
	!quotaOk(q, now) && q?.reason !== "resume";

/** The 5-hour utilization the runner reported, 0 once that window has reset. */
function fiveHourUse(q: QuotaReport | undefined, now: number): number {
	const w = q?.windows?.five_hour;
	return w && w.resetsAt > now ? w.utilization : 0;
}

/** A running ticket reserves at least this part of its booking: most go on past it (FOX-350). */
const MIN_RESERVED_PART = 0.5;

/**
 * What `t`'s booking still needs after `spent` USD, as a share of the
 * account's 5-hour total. The whole booking counts as at most half the
 * threshold, so a big ticket can always start in a fresh window;
 * TICKET_QUOTA_SHARE while the total or the booking is not known (FOX-196).
 */
function bookedShare(
	t: TicketRow | undefined,
	spent: number,
	total: number | undefined,
	threshold: number,
): number {
	const booking = t && bookingUsd(t);
	if (booking === undefined || !total) return TICKET_QUOTA_SHARE;
	const share = Math.min(booking / total, threshold / 2);
	return Math.max(share * MIN_RESERVED_PART, share - spent / total);
}

/** The shares add up to `threshold`; in ten-thousandths, so 0 + 4 × 0.2 is exactly 0.8. */
function reaches(threshold: number, ...shares: number[]): boolean {
	const pct = (x: number) => Math.round(x * 10_000);
	return shares.reduce((sum, x) => sum + pct(x), 0) >= pct(threshold);
}

/**
 * The ticket held by estimate `b` may still start before the window resets
 * (FOX-204): use only grows until then, so only what running tickets reserve
 * can give way.
 */
export const mayFitThisWindow = (
	b: Extract<StartBlock, { kind: "estimate" }>,
): boolean => !reaches(b.threshold, b.utilization, b.needed);

/**
 * Whether ticket `self` may start on runner `on` now, and why not: (a) it
 * runs `limit` tickets already; (b) its quota gate is shut by use (a gate
 * shut only for a pending resume does not count); (c) the 5-hour estimate
 * — its reported use, plus what each running ticket on a runner of its
 * account (`sameAccount`, FOX-107; default every runner) still reserves,
 * plus this one's booking (`bookedShare`, FOX-196) — reaches its 5-hour
 * threshold. A ticket holding a place (heldUntil, FOX-73) counts as running
 * on its runner in (a) and (c); `self` starting on the place it holds is
 * not counted against itself, and skips (c): its share is in already.
 * A pending ticket (`isPending`: its test job waits, FOX-161) counts only in
 * (c): it goes on once the tests end (FOX-350). A 續工 on its runner
 * (`resumesWork`, FOX-120) skips (b) and (c) and is held only by a rejected
 * window.
 */
export function startBlock(
	on: RunnerId,
	quota: QuotaReport | undefined,
	limit: number,
	tickets: readonly TicketRow[],
	now = Date.now(),
	self?: TicketRow,
	sameAccount: (id: RunnerId, agent?: string) => boolean = () => true,
): StartBlock | undefined {
	const others = self ? tickets.filter((t) => t.id !== self.id) : tickets;
	const held = others.filter((t) => heldUntil(t, now) !== undefined);
	const mine = [
		...runningOn(others, on),
		...held.filter((t) => t.ranOn === on),
	].map((t) => t.id);
	if (mine.length >= limit)
		return {
			kind: "full",
			runner: on,
			running: mine,
			held: held.filter((t) => t.ranOn === on).map((t) => t.id),
			limit,
		};
	// A 續工 on its own runner (FOX-120): only a rejected window holds it.
	if (self?.ranOn === on && resumesWork(self)) {
		const until = rejectedUntil(quota, now);
		return until === undefined
			? undefined
			: {
					kind: "quota",
					runner: on,
					...(until !== Infinity && { resetsAt: until }),
				};
	}
	if (usageShut(quota, now))
		return {
			kind: "quota",
			runner: on,
			...(quota?.resetsAt !== undefined && { resetsAt: quota.resetsAt }),
		};
	const ours = (t: TicketRow) => !t.ranOn || sameAccount(t.ranOn, t.agent);
	const running = [
		...others.filter((t) => t.status === "running"),
		...held,
	].filter(ours);
	const utilization = fiveHourUse(quota, now);
	const threshold =
		quota?.thresholds?.five_hour ?? DEFAULT_QUOTA_THRESHOLDS.five_hour;
	const total = quota?.fiveHourTotal;
	const reserved = running.reduce(
		(sum, t) => sum + bookedShare(t, t.costUsd ?? 0, total, threshold),
		0,
	);
	const needed = bookedShare(self, 0, total, threshold);
	if (reaches(threshold, utilization, reserved, needed))
		return {
			kind: "estimate",
			runner: on,
			utilization,
			running: running.length,
			reserved,
			needed,
			threshold,
		};
	return undefined;
}

/** The earliest future moment a block of `quota` may lift by time alone. */
export function quotaNextChange(
	quota: QuotaReport | undefined,
	now = Date.now(),
): number | undefined {
	const times = [
		quota?.resetsAt,
		...Object.values(quota?.windows ?? {}).map((w) => w.resetsAt),
	].filter((t): t is number => t !== undefined && t > now);
	return times.length ? Math.min(...times) : undefined;
}

/** 「Lab is at its limit (3/3)」 and the like (`name` names a runner); `time` formats a reset (default resetText: HH:MM today, else with the date). */
export function startBlockText(
	b: StartBlock,
	name: (id: RunnerId) => string,
	time: (ms: number) => string = (ms) => resetText(ms),
): string {
	const who = name(b.runner);
	switch (b.kind) {
		case "full":
			return `${who} is at its limit (${b.running.length}/${b.limit})`;
		case "quota":
			return b.resetsAt === undefined
				? `${who} quota paused`
				: `Quota paused, resets at ${time(b.resetsAt)}`;
		case "estimate": {
			const pct = (x: number) => `${Math.round(x * 100)}%`;
			return `Estimated quota too low (5h at ${pct(b.utilization)}, ${b.running} running still reserve ${pct(b.reserved)}, this ticket needs ${pct(b.needed)})`;
		}
	}
}

/**
 * What one Save in a runner's Details sends the hub (FOX-303): only what
 * changed. Thresholds and total go to the account the agent is logged in to.
 */
export interface RunnerSettings {
	/** Tickets it runs at once. */
	limit?: number;
	/** Test jobs it runs at once. */
	testLimit?: number;
	/** Repo name → it handles it. */
	repos?: Record<string, boolean>;
	/** By agent id. */
	agents?: Record<string, AgentSettings>;
}

export interface AgentSettings {
	thresholds?: StopThresholds;
	/** USD; null = back to the measured one. */
	total?: number | null;
}
