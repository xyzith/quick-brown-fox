/**
 * Followups across tickets (FOX-362): their refs, their status and which ones
 * need the owner's attention. The hub (for sessions) and the page work these
 * out of the tickets with the same functions; none of it is stored.
 */

import {
	type Followup,
	followupsOf,
	parseTicketId,
	type Ticket,
	ticketRef,
} from "./tickets.ts";

/**
 * open = nobody took care of it; converted = became a ticket that is not
 * finished; fixed = marked so, or that ticket is done.
 */
export const FOLLOWUP_STATUSES = [
	"open",
	"converted",
	"acceptable",
	"fixed",
	"merged",
] as const;
export type FollowupStatus = (typeof FOLLOWUP_STATUSES)[number];

/** A followup met by this many tickets is worth attention, severe or not. */
export const RECURRING_TICKETS = 3;

/** How a followup is written across tickets: FOX-7/F2. */
export const followupRef = (ticket: number, fid: string) =>
	`${ticketRef(ticket)}/${fid}`;

/** The ticket and followup id of a ref, else undefined. */
export function parseFollowupRef(
	v: unknown,
): { ticket: number; fid: string } | undefined {
	const m = typeof v === "string" && /^([^/]+)\/(F\d+)$/i.exec(v.trim());
	const ticket = m ? parseTicketId(m[1]) : undefined;
	return m && ticket !== undefined
		? { ticket, fid: m[2].toUpperCase() }
		: undefined;
}

export interface FollowupView {
	ref: string;
	/** The ticket whose session recorded it. */
	origin: Ticket;
	f: Followup;
	status: FollowupStatus;
	/** Every ticket that met it, those of the followups merged into it too. */
	tickets: number[];
}

/** Every followup of `tickets` (all the hub's: one may point at any other). */
export function followupViews(tickets: readonly Ticket[]): FollowupView[] {
	const status = new Map(tickets.map((t) => [t.id, t.status]));
	const views = tickets.flatMap((origin) =>
		followupsOf(origin).map(
			(f): FollowupView => ({
				ref: followupRef(origin.id, f.id),
				origin,
				f,
				status: statusOf(f, status),
				tickets: [],
			}),
		),
	);
	const byRef = new Map(views.map((v) => [v.ref, v]));
	for (const v of views) {
		const met = [v.origin.id, ...(v.f.seen ?? []).map((s) => s.ticket)];
		// A merged one counts for itself and for all it was merged into.
		let to: FollowupView | undefined = v;
		while (to) {
			to.tickets = [...new Set([...to.tickets, ...met])];
			to = to.f.closed?.into ? byRef.get(to.f.closed.into) : undefined;
		}
	}
	return views;
}

/** The followups of `t` as given, which may be newer than its copy in `all`. */
export const followupViewsOf = (
	t: Ticket,
	all: readonly Ticket[],
): FollowupView[] =>
	followupViews([...all.filter((x) => x.id !== t.id), t]).filter(
		(v) => v.origin === t,
	);

function statusOf(
	f: Followup,
	tickets: ReadonlyMap<number, Ticket["status"]>,
): FollowupStatus {
	if (f.closed) return f.closed.as;
	if (f.convertedTo === undefined) return "open";
	const to = tickets.get(f.convertedTo);
	return to === "done" ? "fixed" : to === "cancelled" ? "open" : "converted";
}

/** What the owner's list shows by default, and the entry counts. */
export const needsAttention = (v: FollowupView): boolean =>
	v.status === "open" &&
	(v.f.severity === "severe" || v.tickets.length >= RECURRING_TICKETS);

/** Open and never graded: what a triage session is for. */
export const isUngraded = (v: FollowupView): boolean =>
	v.status === "open" && !v.f.severity;

/** The planner session on an open followup, if one is planning it now. */
export const plannedIn = (v: FollowupView): string | undefined =>
	v.status === "open" && !v.f.planClosed ? v.f.planning : undefined;

/** Whether `query` (lower case) is in what a followup says. */
export const followupMatches = (v: FollowupView, query: string): boolean =>
	[v.ref, v.f.title, v.f.note, v.f.effect].some((x) =>
		x?.toLowerCase().includes(query),
	);
