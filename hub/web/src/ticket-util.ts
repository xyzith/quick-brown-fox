/**
 * Labels and small helpers shared by the Tickets tab's elements
 * (<fox-tickets>, <fox-ticket-list>, <fox-ticket-detail>, <fox-ticket-form>).
 * No element is defined here, so Node tests can import it.
 */
import type {
	AgentRef,
	FollowupKind,
	Priority,
	QuotaReport,
	Repo,
	RunnerId,
	RunnerState,
	RunnerView,
	StartBlock,
	Ticket,
	TicketRow,
	TicketStatus,
} from "../../../shared/src/index.ts";
import {
	ALL_CAPS,
	agentRunsTicket,
	agentsFor,
	CONFLICT_AUTH_TYPE,
	type DependencyInfo,
	dependsOf,
	heldUntil,
	hhmm,
	isPending,
	KIND_LABEL,
	kindOf,
	manualLeft,
	mergeConflicts,
	PRIORITIES,
	priorityOf,
	RERUN_MS,
	reservedFor,
	resetText,
	runnerProblem,
	sameAccountAs,
	startBlock,
	startBlockText,
	takesWork,
	ticketRef,
} from "../../../shared/src/index.ts";
import { el, icon } from "./dom.ts";
import type { TagTone } from "./tag.ts";

export const STATUS: Record<TicketStatus, string> = {
	draft: "Draft",
	ready: "Approved",
	running: "Running",
	blocked: "Blocked",
	review: "In review",
	done: "Done",
	cancelled: "Cancelled",
};
/** Shown instead of Done while steps for after 驗收 are left (`manualLeft`, FOX-199). */
export const MANUAL_LABEL = "Manual steps";
/** Each status's <fox-tag> colour (FOX-49 colours, FOX-60 tag). */
const STATUS_TONE: Record<TicketStatus, TagTone> = {
	draft: "kw",
	ready: "fresh",
	running: "run",
	blocked: "bad",
	review: "ask",
	done: "good",
	cancelled: "muted",
};
/**
 * A ticket's status as a coloured <fox-tag>, list and detail alike; a pending
 * one (`isPending`: running but holding no runner slot, FOX-170) shows Pending
 * in the ask tone, though its status stays running. So does a done one with
 * manual steps left (`manualLeft`, FOX-199): Manual steps.
 */
export const statusTag = (t: TicketRow) => {
	if (isPending(t)) return el("fox-tag", { tone: "ask" }, "Pending");
	if (manualLeft(t)) return el("fox-tag", { tone: "ask" }, MANUAL_LABEL);
	return el("fox-tag", { tone: STATUS_TONE[t.status] }, STATUS[t.status]);
};
/**
 * A repo's short name (FOX-239), in capitals: the first letter of each part
 * of its name, or the first three letters of a name with only one part.
 */
export function repoShort(name: string): string {
	const parts = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
	const short =
		parts.length > 1 ? parts.map((p) => p[0]).join("") : name.slice(0, 3);
	return short.toUpperCase();
}
/**
 * A listed repo's hue in degrees: the list spread evenly over the colour
 * wheel, so no two repos share one. Undefined for a repo off the list.
 */
export function repoHue(
	name: string,
	repos: readonly Repo[],
): number | undefined {
	const i = repos.findIndex((r) => r.name === name);
	return i < 0 ? undefined : (i * 360) / repos.length;
}
/**
 * A ticket's repo as a tinted <fox-tag> (FOX-239), list and detail alike: the
 * short name in the repo's colour, grey once it is off the list; its tooltip
 * and accessible name are the full name.
 */
export function repoTag(name: string, repos: readonly Repo[]) {
	const tag = el(
		"fox-tag",
		// An aria-label needs a role that takes a name.
		{ tint: true, tone: "muted", role: "img", "aria-label": name, title: name },
		repoShort(name),
	);
	const hue = repoHue(name, repos);
	if (hue !== undefined) tag.hue = hue;
	return tag;
}
/** The <fox-tag> of a criterion's e2e state: Passing / Failing coloured, Not run plain with a faint border. */
export const e2eTag = (e: keyof typeof E2E) =>
	e === "pending"
		? el("fox-tag", { faint: true }, E2E[e])
		: el("fox-tag", { tone: e === "passing" ? "good" : "bad" }, E2E[e]);
/**
 * A ticket's kind (FOX-104) as a plain <fox-tag> in a `span.kind`, list and
 * detail alike, spaced so it reads as its own word next to the title.
 */
export const kindTag = (t: Pick<Ticket, "kind">) =>
	el(
		"span.kind",
		{},
		" ",
		el("fox-tag", { faint: true }, KIND_LABEL[kindOf(t)]),
		" ",
	);
/**
 * A refactor, docs or art ticket's criterion (FOX-104): Review-checked with its
 * session's note, or Not checked; apart from any e2e state.
 */
export const checkTags = (c: Ticket["acceptance"][number]) =>
	c.checked
		? [
				el("fox-tag", { tone: "good" }, "Review-checked"),
				el("span.check-note", {}, c.checked.note),
			]
		: [el("fox-tag", { faint: true }, "Not checked")];
/** Button labels for the user's own status moves. */
const MOVE: Partial<Record<TicketStatus, string>> = {
	ready: "Approve",
	draft: "Back to draft",
	done: "Mark done",
	cancelled: "Cancel ticket",
};
export const FOLLOWUP_KIND: Record<FollowupKind, string> = {
	existing: "Pre-existing",
	unfinished: "Unfinished",
};

const PRIORITY: Record<Priority, string> = {
	low: "Low",
	medium: "Medium",
	high: "High",
};
export const E2E = {
	pending: "Not run",
	failing: "Failing",
	passing: "Passing",
} as const;

/** The list's 「Conflicts」 mark: 驗收 would hit a merge conflict now (#34). */
export function conflictBadge(t: TicketRow): HTMLElement | "" {
	return mergeConflicts(t)
		? el("fox-tag", { solid: true, tone: "bad" }, "Conflicts")
		: "";
}

/** 「Session stopped」: an error stopped its session and nothing goes on by itself (FOX-357). */
export const stoppedTag = (t: TicketRow): HTMLElement | "" =>
	t.sessionStop ? el("fox-tag", { tone: "bad" }, "Session stopped") : "";

const PRIORITY_ICON: Record<Priority, string> = {
	low: "chevron-down",
	medium: "equal",
	high: "chevrons-up",
};

/** The priority's icon before a ticket's title (FOX-237), named 「High priority」 etc.; its colour is in app.css. */
export function prioIcon(t: TicketRow): HTMLElement {
	const p = priorityOf(t);
	const name = `${PRIORITY[p]} priority`;
	return el(
		`span.prio.${p}`,
		{ role: "img", "aria-label": name, title: name },
		icon(PRIORITY_ICON[p]),
	);
}

export function prioritySelect(
	current: Priority,
	/** Its form field name (<fox-form>). */
	name?: string,
): HTMLSelectElement {
	return el(
		"select",
		name ? { name } : {},
		...[...PRIORITIES]
			.reverse()
			.map((p) =>
				el("option", { value: p, selected: p === current }, PRIORITY[p]),
			),
	);
}

/** 「FOX-7 (Done)」; a missing ticket says so. */
export function depLabel(d: DependencyInfo): string {
	return `${ticketRef(d.id)} (${d.status ? STATUS[d.status] : "not found"})`;
}

/** 「Depends on: FOX-7 (Done), FOX-8 (Running)」 */
export function depsText(deps: DependencyInfo[]): string {
	return `Depends on: ${deps.map(depLabel).join(", ")}`;
}

/** 「FOX-N was cancelled」 for each cancelled prerequisite: the owner removes it. */
export function cancelledDeps(deps: DependencyInfo[]): string[] {
	return deps
		.filter((d) => d.status === "cancelled")
		.map((d) => `Prerequisite ${ticketRef(d.id)} was cancelled: remove it`);
}

/** A ticket's prerequisites as the Depends on field shows them: "FOX-7, FOX-8". */
export function depsField(t: TicketRow): string {
	return dependsOf(t).map(ticketRef).join(", ");
}

/** "7, #8 FOX-9" → ["7", "#8", "FOX-9"]; the hub checks them. */
export function idsOf(text: string): string[] {
	return text.split(/[\s,，、]+/).filter(Boolean);
}

export function moveLabel(from: TicketStatus, to: TicketStatus): string {
	if (to === "ready" && from === "review") return "Send back";
	if (to === "ready" && from === "blocked") return "Unblock";
	return MOVE[to] ?? `→ ${STATUS[to]}`;
}

export function who(by: string) {
	if (by === "user") return "you";
	if (by === "runner") return "runner";
	return by.replace(/^session:/, "").slice(0, 8);
}

/** The runners as the page last heard of them (DeviceConn status, FOX-106). */
export interface RunnerBoard {
	/** Every runner the hub knows, revoked ones included. */
	runners: readonly RunnerView[];
	/** The owner's runner order. */
	order: readonly RunnerId[];
	/** The owner's order of every runner's agents (FOX-178). */
	agentOrder: readonly Required<AgentRef>[];
}

/** The board before the hub said anything. */
export const NO_BOARD: RunnerBoard = { runners: [], order: [], agentOrder: [] };

/** What the page knows of runner `id` (offline when the hub does not list it). */
export function runnerStatus(r: RunnerBoard, id: RunnerId): RunnerView {
	return (
		r.runners.find((x) => x.id === id) ?? {
			id,
			name: id,
			online: false,
			limit: 1,
			caps: { ...ALL_CAPS },
			agents: [],
		}
	);
}

/** Runner `id`'s name for the page: 「Lab」, 「Lab (revoked)」. */
export function runnerName(r: RunnerBoard, id: RunnerId): string {
	const v = runnerStatus(r, id);
	return v.revoked ? `${v.name} (revoked)` : v.name;
}

/** A runner as the scheduler would see it, from what the page knows. */
export function runnerState(r: RunnerBoard, id: RunnerId): RunnerState {
	const v = runnerStatus(r, id);
	return {
		online: v.online,
		name: runnerName(r, id),
		...(v.revoked && { revoked: true }),
		...(v.autoStart !== undefined && { autoStart: v.autoStart }),
		...(v.quota && { quota: v.quota }),
		...(v.env && { env: v.env }),
		...(v.claude?.account && { account: v.claude.account }),
		caps: v.caps,
		...(v.repoOff && { repoOff: v.repoOff }),
	};
}

/** One agent as the scheduler would see it (FOX-178); no agent = its runner. */
function agentState(r: RunnerBoard, { runner, agent }: AgentRef): RunnerState {
	const s = runnerState(r, runner);
	if (agent === undefined) return s;
	const v = runnerStatus(r, runner);
	const a = v.agents.find((x) => x.id === agent);
	if (!a) return { ...s, online: false };
	const { quota: _q, account: _a, env, ...own } = s;
	return {
		...own,
		...(a.quota && { quota: a.quota }),
		...(a.claude.account && { account: a.claude.account }),
		env: { ...env, claude: a.problem },
		caps: {
			...v.caps,
			tickets: v.caps.tickets && a.caps.tickets,
			chat: v.caps.chat && a.caps.chat,
		},
		art: a.caps.art,
	};
}

/** startBlock for that agent, from what the page knows. */
function agentBlock(
	t: TicketRow,
	r: RunnerBoard,
	list: readonly TicketRow[],
	{ runner, agent }: AgentRef,
	now: number,
): StartBlock | undefined {
	const states = (id: RunnerId, a?: string) =>
		agentState(r, { runner: id, agent: a });
	return startBlock(
		runner,
		states(runner, agent).quota,
		runnerStatus(r, runner).limit,
		list,
		now,
		t,
		sameAccountAs(states, runner, agent),
	);
}

/**
 * Why Start on a ready ticket is off (FOX-54): the machine or the account
 * of the agent it would start with (startAgent) is full, out of quota or
 * the 5-hour estimate says no. The hub refuses the start then anyway; a
 * conflict return is exempt there, so here too.
 */
export function startBlockOf(
	t: TicketRow,
	r: RunnerBoard,
	list: readonly TicketRow[],
	repos: readonly Repo[],
	now = Date.now(),
	/** The runner the owner picked for it (no ranOn yet). */
	on?: RunnerId,
): StartBlock | undefined {
	if (!r.runners.length || t.authorization?.type === CONFLICT_AUTH_TYPE)
		return undefined;
	const ref = startAgent(t, r, list, repos, now, on);
	return ref && agentBlock(t, r, list, ref, now);
}

/**
 * The agent a manual Start runs `t` with (FOX-178), on runner `on` when
 * given: the first in the owner's order that can run it and is not stopped
 * by a gate, one that is paused only when no other is left (a pause does
 * not turn Start off), else the first that can run it at all.
 */
export function startAgent(
	t: TicketRow,
	r: RunnerBoard,
	list: readonly TicketRow[],
	repos: readonly Repo[],
	now = Date.now(),
	on?: RunnerId,
): AgentRef | undefined {
	// A runner whose agents are not known is one entry of its own.
	const order: AgentRef[] = [
		...r.agentOrder,
		...r.order
			.filter((id) => !r.agentOrder.some((a) => a.runner === id))
			.map((runner) => ({ runner })),
	];
	const all = agentsFor(t, order).filter((a) => !on || a.runner === on);
	const able = all.filter((a) => {
		const s = agentState(r, a);
		return s.online && agentRunsTicket(a, t, s, repos);
	});
	const free = able.filter((a) => !agentBlock(t, r, list, a, now));
	return (
		free.find((a) => agentState(r, a).autoStart !== false) ??
		free[0] ??
		able[0] ??
		// The owner may name a runner that takes no new tickets (FOX-121).
		(on
			? (all.find((a) => !runnerProblem(agentState(r, a).env)) ?? all[0])
			: undefined)
	);
}

/** One thing that keeps a ready ticket from starting (FOX-178). */
export interface WaitReason {
	/** The same thing has the same key: a runner, an account or an agent. */
	key: string;
	text: string;
	/** The full runner, to list what runs there. */
	full?: Extract<StartBlock, { kind: "full" }>;
	/** The quota that holds it: it may lift by time alone. */
	quota?: QuotaReport;
}

/** That agent's account for the page: its email, else its runner and id. */
function accountName(r: RunnerBoard, { runner, agent }: AgentRef): string {
	const v = runnerStatus(r, runner);
	const login = agent ? v.agents.find((a) => a.id === agent)?.claude : v.claude;
	return (
		login?.email ?? [runnerName(r, runner), agent].filter(Boolean).join(" ")
	);
}

/** `b` in words; one of an account's quota also names the account. */
function blockReason(r: RunnerBoard, ref: AgentRef, b: StartBlock): WaitReason {
	const text = startBlockText(b, (id) => runnerName(r, id));
	if (b.kind === "full") return { key: `full:${b.runner}`, text, full: b };
	const { account, quota } = agentState(r, ref);
	return {
		key: `quota:${account ?? ""}`,
		text: `${text} (${accountName(r, ref)})`,
		...(quota && { quota }),
	};
}

/**
 * What keeps ready ticket `t` waiting (FOX-178), each thing once: why Start
 * is off (startBlockOf), and when no agent can take it now,
 * what stops each one online that could run it: its machine is full, its
 * account's quota, a pause, or a higher-priority ticket its account is
 * reserved for (reservedFor, FOX-204; Start stays on then). An art ticket no
 * agent has Art on for says only that.
 */
export function waitReasons(
	t: TicketRow,
	r: RunnerBoard,
	list: readonly TicketRow[],
	repos: readonly Repo[],
	now = Date.now(),
	/** The runner the owner picked for it (no ranOn yet). */
	on?: RunnerId,
): WaitReason[] {
	const found = new Map<string, WaitReason>();
	const add = (w: WaitReason) => found.has(w.key) || found.set(w.key, w);
	const block = startBlockOf(t, r, list, repos, now, on);
	const start = block && startAgent(t, r, list, repos, now, on);
	if (start) add(blockReason(r, start, block));
	const shown = [...found.values()];
	if (t.authorization?.type === CONFLICT_AUTH_TYPE) return shown;
	const refs = agentsFor(t, r.agentOrder);
	// Art is off until the owner ticks it (FOX-176): nothing would say why it
	// waits. Not known (a runner offline since the hub started) is not off.
	if (
		kindOf(t) === "art" &&
		!t.agent &&
		refs.length &&
		refs.every((ref) => agentState(r, ref).art === false)
	)
		return [
			{
				key: "art",
				text: "No agent it can go to has Art on: tick Art for an agent in the Runners tab",
			},
		];
	const reserved = reservedFor(t, {
		tickets: list,
		runner: (runner, agent) => agentState(r, { runner, agent }),
		repos,
		order: r.agentOrder,
		limits: Object.fromEntries(r.runners.map((v) => [v.id, v.limit])),
		now,
	});
	for (const ref of refs) {
		const { runner } = ref;
		const s = agentState(r, ref);
		if (!s.online || !agentRunsTicket(ref, t, s, repos)) continue;
		if (s.autoStart === undefined) return shown; // not reported yet
		if (!s.autoStart) {
			// The runner's switch stops all its agents: named once.
			add({
				key: `off:${runner}`,
				text: `${runnerName(r, runner)} auto-start is off`,
			});
			continue;
		}
		const b =
			agentBlock(t, r, list, ref, now) ??
			// Shut only for a session waiting to resume: the scheduler waits too.
			(takesWork(s, now, t)
				? undefined
				: {
						kind: "quota" as const,
						runner,
						...(s.quota?.resetsAt !== undefined && {
							resetsAt: s.quota.resetsAt,
						}),
					});
		const first = reserved.get(s.account);
		if (b) add(blockReason(r, ref, b));
		else if (first)
			add({
				key: `reserved:${s.account ?? ""}`,
				text: `Waiting for ${ticketRef(first.id)}: higher priority, next to use this quota (${accountName(r, ref)})`,
				...(s.quota && { quota: s.quota }),
			});
		else return shown;
	}
	return [...found.values()];
}

/** 「Place held until HH:MM」 while ticket `t` holds its runner place (FOX-73), else "". */
export function holdText(t: TicketRow, now = Date.now()): string {
	const end = heldUntil(t, now);
	return end === undefined ? "" : `Place held until ${hhmm(end)}`;
}

/** 「Waiting for e2e tests (Lab offline)」 while ticket `t` gave up its runner slot for a test job (FOX-161), else "". */
export function waitTestText(
	t: TicketRow,
	nameOf: (id: RunnerId) => string,
): string {
	const w = t.status === "running" ? t.waitingTest : undefined;
	if (!w) return "";
	return w.due
		? `Test job for ${w.kind} ended, waking the session`
		: `Waiting for ${w.kind} tests (${w.runners.map(nameOf).join(", ")} offline)`;
}

/** 「Quota paused, resets at HH:MM」 (a later day: 12/10 14:00, FOX-120) while a runner's quota gate is closed. */
export function quotaPaused(q: QuotaReport | undefined): HTMLElement | "" {
	if (!q || q.ok || q.resetsAt === undefined || q.resetsAt <= Date.now())
		return "";
	return el(
		"span.sub.bad",
		{},
		`Quota paused, resets at ${resetText(q.resetsAt)}`,
	);
}

/** Says something the parent acts on (open a ticket, a session, …). */
export function emit<T>(from: HTMLElement, type: string, detail: T) {
	from.dispatchEvent(new CustomEvent<T>(type, { detail, bubbles: true }));
}

/**
 * A RERUN_MS interval that calls `render` while `on` (FOX-77: what shows
 * changes by time alone, e.g. a quota block or a held place), kept as it is
 * while it stays on; cleared and undefined when off.
 */
export function rerunWhile(
	cur: ReturnType<typeof setInterval> | undefined,
	on: boolean,
	render: () => void,
): ReturnType<typeof setInterval> | undefined {
	if (on) return cur ?? setInterval(render, RERUN_MS);
	clearInterval(cur);
	return undefined;
}
