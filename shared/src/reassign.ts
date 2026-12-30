import { CONFLICT_AUTH_TYPE } from "./authorization.ts";
import { handlesRepo, type RunnerState, repoOffText } from "./capacity.ts";
import { runnerProblem } from "./runner-env.ts";
import type { RunnerId } from "./runner-id.ts";
import { type Handover, type Ticket, ticketRef } from "./tickets.ts";

/**
 * Why the owner cannot reassign `t` to runner `to` now (FOX-65), or
 * undefined: only a ready ticket that ran on another runner, that runner
 * offline (scope B: an online one keeps its ticket), the target online and
 * able to run the repo (its self-check, which also wants fox-sync), and no
 * 驗收 conflict return pending. The page turns 改派 off with it; the hub
 * refuses the same.
 */
export function reassignBlock(
	t: Pick<Ticket, "status" | "ranOn" | "repo" | "authorization">,
	to: RunnerId,
	runner: (
		id: RunnerId,
	) => Pick<RunnerState, "online" | "env" | "name" | "repoOff">,
): string | undefined {
	const name = (id: RunnerId) => runner(id).name ?? id;
	if (t.status !== "ready") return "Only an approved ticket can be reassigned";
	const from = t.ranOn;
	if (!from)
		return "It has not run on any runner yet: pick one in Start on and Start it";
	if (from === to) return `The ticket is already on ${name(to)}`;
	if (!handlesRepo(runner(to), t.repo)) return repoOffText(name(to), t.repo);
	if (t.authorization?.type === CONFLICT_AUTH_TYPE)
		return "The ticket holds an Accept conflict grant (being sent back for a conflict fix); it cannot be reassigned";
	if (runner(from).online)
		return `${name(from)} is online: wait for it to hand in or deal with it; it cannot be reassigned`;
	const target = runner(to);
	if (!target.online) return `${name(to)} is offline`;
	const why = runnerProblem(target.env) ?? target.env?.repos?.[t.repo];
	if (why?.includes("fox-sync"))
		return "This repo has no fox-sync, so the code cannot be carried over";
	if (why) return `${name(to)} cannot run this ticket (${why})`;
	return undefined;
}

/** The event a reassign writes: 「Reassigned: Lab → Den (taking over from <commit|base>)」. */
export const reassignText = (h: Handover, name: (id: RunnerId) => string) =>
	`Reassigned: ${name(h.from)} → ${name(h.to)} (taking over from ${h.head ? h.head.slice(0, 12) : "base"})`;

/** Says a grant was signed for another ticket. */
export const otherTicketText = (id: number) =>
	`This grant is for another ticket (${ticketRef(id)})`;
