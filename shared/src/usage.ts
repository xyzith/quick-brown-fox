/**
 * Token usage of tickets and planners (FOX-98): what the 用量 tab and the
 * ticket detail show. The runner counts it from its sessions' out.jsonl
 * (the `result` events' `modelUsage`, cumulative per session like
 * `total_cost_usd`) and reports absolute totals, so a repeat is harmless.
 */

import type { RunnerId } from "./runner-id.ts";
import type { Ticket } from "./tickets.ts";

/** The four kinds of tokens claude bills. All input = input + cacheWrite + cacheRead. */
export type Tokens = {
	input: number;
	cacheWrite: number;
	cacheRead: number;
	output: number;
};

/** What a session did on its ticket: the ticket's own session, an old manager, or a worker. */
export type UsageRole = "ticket" | "manager" | "worker";

/**
 * How long a session's context grew (FOX-114): its main line's API
 * responses (`turns`; a subagent's are not counted) and the largest
 * input + cacheWrite + cacheRead of one of them (`peakContext`). Absent
 * from a runner older than FOX-114.
 */
export type ContextStats = { turns?: number; peakContext?: number };

/** One session's share of a ticket's usage. */
export type SessionUsage = {
	session: string;
	role: UsageRole;
	usd: number;
	tokens: Tokens;
} & ContextStats;

/** One runner's share of a ticket's tokens (its cost is `Ticket.costs[runner]`). */
export type RunnerUsage = { tokens: Tokens; sessions: SessionUsage[] };

/** A planner session's absolute total, stored by the hub per runner + session. */
export type PlannerUsage = {
	runner: RunnerId;
	session: string;
	usd: number;
	tokens: Tokens;
	/** Its last activity (ISO): when its last turn ended. */
	at: string;
} & ContextStats;

export const TOKEN_KEYS = [
	"input",
	"cacheWrite",
	"cacheRead",
	"output",
] as const satisfies readonly (keyof Tokens)[];

export const zeroTokens = (): Tokens => ({
	input: 0,
	cacheWrite: 0,
	cacheRead: 0,
	output: 0,
});

/** a + b, key by key. */
export function addTokens(a: Tokens, b: Tokens): Tokens {
	return {
		input: a.input + b.input,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		cacheRead: a.cacheRead + b.cacheRead,
		output: a.output + b.output,
	};
}

/** Well-formed counts (four whole numbers ≥ 0), else undefined. */
export function parseTokens(v: unknown): Tokens | undefined {
	if (!v || typeof v !== "object") return undefined;
	const o = v as Record<string, unknown>;
	for (const k of TOKEN_KEYS) {
		const n = o[k];
		if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
			return undefined;
	}
	return {
		input: o.input as number,
		cacheWrite: o.cacheWrite as number,
		cacheRead: o.cacheRead as number,
		output: o.output as number,
	};
}

const isUsd = (v: unknown): v is number =>
	typeof v === "number" && Number.isFinite(v) && v >= 0;

export const isCount = (v: unknown): v is number =>
	typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/**
 * `turns` and `peakContext` of a report, each kept only when present and
 * a whole number ≥ 0 (a runner from before FOX-114 sends neither); a
 * malformed one is null, which refuses the report.
 */
function parseContextStats(o: Record<string, unknown>): ContextStats | null {
	const out: ContextStats = {};
	for (const k of ["turns", "peakContext"] as const) {
		if (o[k] === undefined) continue;
		if (!isCount(o[k])) return null;
		out[k] = o[k];
	}
	return out;
}

const ROLES: readonly UsageRole[] = ["ticket", "manager", "worker"];

/** At most this many session shares per runner on a ticket. */
export const MAX_USAGE_SESSIONS = 200;

/**
 * A runner's `cost` args as its usage share (`tokens` and `sessions`);
 * undefined when it sent no tokens (a runner from before FOX-98) or they
 * are malformed.
 */
export function parseRunnerUsage(args: {
	tokens?: unknown;
	sessions?: unknown;
}): RunnerUsage | undefined {
	const tokens = parseTokens(args.tokens);
	if (!tokens) return undefined;
	const list = Array.isArray(args.sessions) ? args.sessions : [];
	const sessions: SessionUsage[] = [];
	for (const s of list.slice(0, MAX_USAGE_SESSIONS)) {
		const o = (s ?? {}) as Record<string, unknown>;
		const t = parseTokens(o.tokens);
		const stats = parseContextStats(o);
		if (
			!stats ||
			typeof o.session !== "string" ||
			!o.session ||
			o.session.length > 100 ||
			!ROLES.includes(o.role as UsageRole) ||
			!isUsd(o.usd) ||
			!t
		)
			return undefined;
		sessions.push({
			session: o.session,
			role: o.role as UsageRole,
			usd: o.usd,
			tokens: t,
			...stats,
		});
	}
	return { tokens, sessions };
}

/** A runner's `planner.usage` args, else undefined. */
export function parsePlannerReport(
	args: Record<string, unknown>,
): Omit<PlannerUsage, "runner" | "session"> | undefined {
	const tokens = parseTokens(args.tokens);
	const at = typeof args.at === "string" ? Date.parse(args.at) : Number.NaN;
	const stats = parseContextStats(args);
	if (!tokens || !stats || !isUsd(args.usd) || Number.isNaN(at))
		return undefined;
	return { usd: args.usd, tokens, at: new Date(at).toISOString(), ...stats };
}

const allInput = (t: Tokens) => t.input + t.cacheWrite + t.cacheRead;

/** cacheRead ÷ all input; undefined without tokens or with no input. */
export function hitRate(t: Tokens | undefined): number | undefined {
	return t && allInput(t) > 0 ? t.cacheRead / allInput(t) : undefined;
}

/** cacheWrite ÷ all input; undefined without tokens or with no input. */
export function writeRatio(t: Tokens | undefined): number | undefined {
	return t && allInput(t) > 0 ? t.cacheWrite / allInput(t) : undefined;
}

/** "345,678", or "—" for an unknown count. */
export const countText = (v: number | undefined) =>
	v === undefined ? "—" : v.toLocaleString("en-US");

/** "92.1%", or "—" for no ratio. */
export const pctText = (r: number | undefined) =>
	r === undefined ? "—" : `${(r * 100).toFixed(1)}%`;

/** What the Usage tab shows of a ticket. */
export type TicketUsage = Pick<
	Ticket,
	"id" | "title" | "status" | "weight" | "costUsd" | "usage" | "updatedAt"
>;

/** A ticket's tokens summed over its runners; undefined if none reported any. */
export function ticketTokens(t: {
	usage?: Partial<Record<RunnerId, RunnerUsage>>;
}): Tokens | undefined {
	const parts = Object.values(t.usage ?? {}).filter(
		(u): u is RunnerUsage => !!u,
	);
	return parts.length
		? parts.reduce((a, u) => addTokens(a, u.tokens), zeroTokens())
		: undefined;
}

/**
 * Several sessions' context stats as one: turns summed, the largest peak;
 * each undefined when no part has it (runners from before FOX-114).
 */
export function sumContextStats(parts: readonly ContextStats[]): ContextStats {
	const out: ContextStats = {};
	for (const p of parts) {
		if (p.turns !== undefined) out.turns = (out.turns ?? 0) + p.turns;
		if (p.peakContext !== undefined)
			out.peakContext = Math.max(out.peakContext ?? 0, p.peakContext);
	}
	return out;
}

/** Every runner's session shares of a ticket. */
export const ticketSessions = (t: {
	usage?: Partial<Record<RunnerId, RunnerUsage>>;
}): SessionUsage[] =>
	Object.values(t.usage ?? {}).flatMap((u) => u?.sessions ?? []);
