import {
	type AuthCheck,
	type DependencyInfo,
	dependencyMet,
	dependsOf,
	type Ticket,
	ticketRef,
} from "@fox/shared";

/**
 * A ticket session's foreground wait for its test job (FOX-122): inside the
 * 30 min a Bash call may wait; past it the session gets the job id.
 */
export const TEST_WAIT_MS = 25 * 60_000;

/** env.claude when the runner has no agent (FOX-177): no ticket goes to it. */
export const NO_AGENT = "No agent: add one on its Runner card";

export const RESTARTING =
	"This runner is updating to the hub's version and restarting; try again later";

/** A ticket op that never reached the hub, or got no answer (may be tried again). */
export class HubAway extends Error {}

/** How long a 驗收 (or a cancel's cleanup) waits for a hub that is away. */
export const HUB_WAIT_MS = 5 * 60_000;

/** startTicket refusing a ticket whose prerequisites are not done: it stays ready. */
export class WaitingOnPrerequisites extends Error {}

/** 「Waiting for FOX-N to be done」 (as the page says it) for the prerequisites of `t` not done yet, or undefined. */
export function waitingOn(t: Ticket, deps: DependencyInfo[]) {
	const waiting = dependsOf(t).filter(
		(d) => !deps.some((x) => x.id === d && dependencyMet(x)),
	);
	return waiting.length
		? `Waiting for ${waiting.map(ticketRef).join(", ")} to be done`
		: undefined;
}

export const WHY: Record<Exclude<AuthCheck, { ok: true }>["reason"], string> = {
	missing: "no start authorization",
	malformed: "malformed start authorization",
	"unknown-key": "not signed by a paired device",
	"bad-signature": "bad signature",
	ticket: "signed for another ticket",
	spec: "the spec changed after approval",
	head: "the conflict grant is for another hand-in",
	notes: "the override notes changed after approval",
};
