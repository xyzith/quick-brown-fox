import {
	manualLeft,
	type Repo,
	type TicketMatches,
	type TicketRow,
	type TicketStatus,
} from "../../../shared/src/index.ts";
import type { Store } from "./repos.ts";

/** Every status, in the order the page shows them. */
export const ALL_STATUSES: readonly TicketStatus[] = [
	"draft",
	"ready",
	"running",
	"blocked",
	"review",
	"done",
	"cancelled",
];

/** A filter choice: a status, or "manual" (done with manual steps left, FOX-199). */
export type FilterStatus = TicketStatus | "manual";

/** Every filter choice, in the order the filter shows them. */
export const FILTER_STATUSES: readonly FilterStatus[] = ALL_STATUSES.flatMap(
	(s): FilterStatus[] => (s === "done" ? ["manual", s] : [s]),
);

/** The one choice a ticket belongs to. */
const filterStatus = (t: TicketRow): FilterStatus =>
	manualLeft(t) ? "manual" : t.status;

/** The 工單 list's filter: statuses shown (none = all), and one repo (its name) or "" = all. */
export interface TicketFilter {
	statuses: FilterStatus[];
	repo: string;
}

/** localStorage key of the 工單 filter (JSON TicketFilter + `manual: true`). */
export const FILTER_KEY = "fox.ticketFilter";

/** Default: everything not finished (no done, no cancelled; manual steps left counts as not finished), every repo. */
export function defaultFilter(): TicketFilter {
	return {
		statuses: FILTER_STATUSES.filter((s) => s !== "done" && s !== "cancelled"),
		repo: "",
	};
}

/**
 * The saved filter; missing or unparsable → the default. Unknown statuses are dropped.
 * One saved before the "manual" choice existed (no `manual: true`) gets it
 * ticked, unless nothing is ticked (= all).
 */
export function loadFilter(store: Store): TicketFilter {
	const raw = store.get(FILTER_KEY);
	if (!raw) return defaultFilter();
	try {
		const v = JSON.parse(raw) as Partial<TicketFilter> & {
			manual?: boolean;
		};
		if (!v || typeof v !== "object" || !Array.isArray(v.statuses))
			return defaultFilter();
		const saved = FILTER_STATUSES.filter((s) => v.statuses?.includes(s));
		const addManual = !v.manual && saved.length > 0;
		return {
			statuses: FILTER_STATUSES.filter(
				(s) => saved.includes(s) || (addManual && s === "manual"),
			),
			repo: typeof v.repo === "string" ? v.repo : "",
		};
	} catch {
		return defaultFilter();
	}
}

export function saveFilter(store: Store, f: TicketFilter) {
	store.set(FILTER_KEY, JSON.stringify({ ...f, manual: true }));
}

/**
 * The repo filter's choices: the repo list `repos`, valued `by` what the
 * items' `repo` holds (tickets: the name, FOX-59; sessions: the list path),
 * plus any off-list repo an item in `list` still has (labelled with it);
 * a session in no repo (a concept discussion, "") adds none.
 */
export function repoOptions(
	list: readonly { repo: string }[],
	repos: readonly Repo[],
	by: "name" | "path" = "name",
): { value: string; name: string }[] {
	const out = repos.map((r) => ({ value: r[by], name: r.name }));
	for (const t of list)
		if (t.repo && !out.some((o) => o.value === t.repo))
			out.push({ value: t.repo, name: t.repo });
	return out;
}

/**
 * The tickets `f` and the search text `query` let through, and how many are
 * hidden. The text matches like `ticket list --query`: title and story in any
 * case, or the ticket's commit by its hash or the start of it; that one ticket
 * is shown whatever its status and repo. A saved repo that is no longer a
 * choice counts as all repos.
 */
export function applyFilter(
	list: TicketRow[],
	f: TicketFilter,
	repos: readonly Repo[],
	matches?: TicketMatches,
): { shown: TicketRow[]; hidden: number; repo: string } {
	const repo = repoOptions(list, repos).some((o) => o.value === f.repo)
		? f.repo
		: "";
	const found = matches && new Set(matches.ids);
	const byCommit = new Set(matches?.commit);
	const shown = list.filter(
		(t) =>
			byCommit.has(t.id) ||
			((!f.statuses.length || f.statuses.includes(filterStatus(t))) &&
				(!repo || t.repo === repo) &&
				(!found || found.has(t.id))),
	);
	return { shown, hidden: list.length - shown.length, repo };
}
