import type { Followup, Ticket, TicketRow } from "../../shared/src/index.ts";

/** Every field is named here, so a new one on Ticket stays out of the list. */
export const ticketRow = (t: Ticket): TicketRow => ({
	id: t.id,
	title: t.title,
	kind: t.kind,
	repo: t.repo,
	status: t.status,
	weight: t.weight,
	priority: t.priority,
	dependsOn: t.dependsOn,
	ranOn: t.ranOn,
	agent: t.agent,
	approvedAt: t.approvedAt,
	updatedAt: t.updatedAt,
	costUsd: t.costUsd,
	waitingTest: t.waitingTest,
	mergeCheck: t.mergeCheck,
	booking: t.booking && { usd: t.booking.usd },
	bookingBaseline: t.bookingBaseline && { usd: t.bookingBaseline.usd },
	blocker: t.blocker && { at: t.blocker.at, by: t.blocker.by },
	delivery: t.delivery && { head: t.delivery.head, at: t.delivery.at },
	handover: t.handover && { at: t.handover.at },
	sessionStop: t.sessionStop && { at: t.sessionStop.at },
	authorization: t.authorization && { type: t.authorization.type },
	decisions: t.decisions.map(({ review }) => ({ review })),
	manualSteps: t.manualSteps?.map(({ when, doneAt }) => ({ when, doneAt })),
	followups: t.followups?.map(followupMark),
});

const followupMark = (
	f: Followup,
): NonNullable<TicketRow["followups"]>[number] => ({
	id: f.id,
	severity: f.severity,
	convertedTo: f.convertedTo,
	planning: f.planning,
	planClosed: f.planClosed,
	closed: f.closed && { as: f.closed.as, into: f.closed.into },
	seen: f.seen?.map(({ ticket }) => ({ ticket })),
});
