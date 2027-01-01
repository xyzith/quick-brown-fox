import type { SessionInfo } from "../../../shared/src/index.ts";
import { type MultiOption, normalizeChoices } from "./multi-choice.ts";
import type { Store } from "./repos.ts";
import { type SessionState, sessionState } from "./unread.ts";

/** What kind of session a row is (the 類型 filter). */
export type SessionKind = "plain" | "manager" | "planner" | "worker";

export const KIND_LABELS: Record<SessionKind, string> = {
	plain: "Plain",
	manager: "manager",
	planner: "planner",
	worker: "worker",
};

export function sessionKind(s: SessionInfo): SessionKind {
	if (s.parent) return "worker";
	if (s.manager) return "manager";
	if (s.planner) return "planner";
	return "plain";
}

/** One choice of the 狀態 filter: a session's tag, or the 封存ed ones. */
export type StateChoice = SessionState | "archived";

/** The 狀態 filter's choices, in order; 已封存 is exclusive. */
export const STATE_CHOICES: readonly MultiOption<StateChoice>[] = [
	{ value: "busy", label: "Running" },
	{ value: "waiting", label: "Needs answer" },
	{ value: "stopped", label: "Stopped: error" },
	{ value: "idle", label: "Idle" },
	{ value: "setup", label: "Setting up" },
	{ value: "ended", label: "Ended" },
	{ value: "archived", label: "Archived", exclusive: true },
];

/** What the old single-value 「進行中」 (state "live") meant. */
const LIVE: StateChoice[] = ["busy", "waiting", "stopped", "idle", "setup"];

/** The 對話 list's filter; "" / [] = all. */
export interface SessionFilter {
	/** A repo path (SessionInfo.repo). */
	repo: string;
	kind: SessionKind | "";
	/** Tags shown (none = every one not archived), or ["archived"] alone. */
	state: StateChoice[];
}

/** localStorage key of the 對話 filter (JSON SessionFilter). */
export const SESSION_FILTER_KEY = "fox.sessionFilter";

const none = (): SessionFilter => ({ repo: "", kind: "", state: [] });

/**
 * A saved 狀態 as choices, in order. Before FOX-52 it was one string:
 * "live" → the live tags, "" → none, a single tag → that one. Unknown
 * values are dropped; 已封存 with others → 已封存 alone.
 */
function loadState(v: unknown): StateChoice[] {
	return normalizeChoices(
		STATE_CHOICES,
		v === "live" ? LIVE : Array.isArray(v) ? v : [v],
	);
}

/** The saved filter; missing, unparsable or unknown values → all. */
export function loadSessionFilter(store: Store): SessionFilter {
	try {
		const v = JSON.parse(store.get(SESSION_FILTER_KEY) ?? "null") as Record<
			string,
			unknown
		> | null;
		if (!v || typeof v !== "object") return none();
		return {
			repo: typeof v.repo === "string" ? v.repo : "",
			kind:
				typeof v.kind === "string" && Object.hasOwn(KIND_LABELS, v.kind)
					? (v.kind as SessionKind)
					: "",
			state: loadState(v.state),
		};
	} catch {
		return none();
	}
}

export function saveSessionFilter(store: Store, f: SessionFilter) {
	store.set(SESSION_FILTER_KEY, JSON.stringify(f));
}

/** A top-level row and the workers right under it, newest activity first. */
export interface Group {
	head: SessionInfo;
	workers: SessionInfo[];
}

export type SectionKey = "marked" | "active" | "ended" | "archived";

export interface Section {
	key: SectionKey;
	groups: Group[];
	/** Sessions in it, folded workers too. */
	count: number;
}

const newestFirst = (a: SessionInfo, b: SessionInfo) =>
	b.lastActivity.localeCompare(a.lastActivity);
const groupActivity = (g: Group) =>
	[g.head, ...g.workers].reduce(
		(at, s) => (s.lastActivity > at ? s.lastActivity : at),
		"",
	);
export const isLive = (s: SessionInfo) =>
	!s.archived && sessionState(s) !== "ended";

const archivedOnly = (f: SessionFilter) => f.state.includes("archived");

function passes(s: SessionInfo, f: SessionFilter): boolean {
	if (f.repo && s.repo !== f.repo) return false;
	if (f.kind && sessionKind(s) !== f.kind) return false;
	if (archivedOnly(f)) return s.archived === true;
	if (s.archived) return false;
	return !f.state.length || f.state.includes(sessionState(s));
}

/**
 * The marked sessions (FOX-283), each with its workers but those archived on
 * their own.
 */
function markedGroups(list: SessionInfo[]): Group[] {
	return list
		.filter((s) => s.marked)
		.map((head) => ({
			head,
			workers: list
				.filter((s) => s.parent === head.sessionId && !s.archivedAlone)
				.sort(newestFirst),
		}));
}

/**
 * The list as it shows: first the marked groups, whatever `f` says, then of
 * the rest what `f` lets through, in groups (a worker whose manager is not
 * shown is a group of its own), then in sections: 進行中 (a group with any
 * member not ended, shown or not) and 已結束, or only 已封存 when that is the
 * filter. Empty sections are left out.
 */
export function layoutSessions(
	all: SessionInfo[],
	f: SessionFilter,
): Section[] {
	const marked = markedGroups(all);
	const onTop = new Set(marked.flatMap((g) => [g.head, ...g.workers]));
	const list = all.filter((s) => !onTop.has(s));
	const shown = list.filter((s) => passes(s, f));
	const ids = new Set(shown.map((s) => s.sessionId));
	const kids = new Map<string, SessionInfo[]>();
	const heads: SessionInfo[] = [];
	for (const s of shown)
		if (s.parent && ids.has(s.parent))
			kids.set(s.parent, [...(kids.get(s.parent) ?? []), s]);
		else heads.push(s);
	// A live worker keeps its manager's group 進行中, even one the repo /
	// 類型 filter hides (under a 狀態 filter, which asks for what is shown,
	// only a shown one).
	const liveParents = new Set(
		(f.state.length ? shown : list)
			.filter((s) => s.parent && isLive(s))
			.map((s) => s.parent),
	);
	const live: Group[] = [];
	const ended: Group[] = [];
	for (const head of heads) {
		const workers = (kids.get(head.sessionId) ?? []).sort(newestFirst);
		(!archivedOnly(f) && (isLive(head) || liveParents.has(head.sessionId))
			? live
			: ended
		).push({ head, workers });
	}
	const section = (key: SectionKey, gs: Group[]): Section => ({
		key,
		groups: gs
			.map((g) => ({ g, at: groupActivity(g) }))
			.sort((a, b) => b.at.localeCompare(a.at))
			.map((x) => x.g),
		count: gs.reduce((n, g) => n + 1 + g.workers.length, 0),
	});
	return [
		section("marked", marked),
		...(archivedOnly(f)
			? [section("archived", ended)]
			: [section("active", live), section("ended", ended)]),
	].filter((s) => s.count > 0);
}
