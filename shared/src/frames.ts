import {
	capsOf,
	DEFAULT_STOP_THRESHOLDS,
	isRetentionDays,
	isRunnerLimit,
	isStopThresholds,
	type RunnerCaps,
	type StopThresholds,
} from "./capacity.ts";
import { type DeviceList, isDeviceList } from "./device-list.ts";
import { type Envelope, isEnvelope } from "./envelope.ts";
import {
	AGENT_LABEL_MAX,
	type AgentKind,
	isAgentId,
	isAgentKind,
	isSessionId,
} from "./protocol.ts";
import { isRunnerId, type RunnerId } from "./runner-id.ts";
import {
	isTestFiles,
	isTestKind,
	type TestKind,
	type Ticket,
} from "./tickets.ts";

/**
 * Unsigned outer frames on the two WebSockets. The hub reads only these;
 * the signed `env` inside is passed along untouched.
 *
 *   runner ⇄ hub   /runner/ws
 *   browser ⇄ hub  /admin/ws
 */

/**
 * Where the hub sends a browser command (FOX-44): one runner, or `auto` =
 * the first runner online in the owner's order. Absent = `auto`.
 */
export type CmdTarget = RunnerId | "auto";

/** The error when no runner can take a browser command. */
export const NO_RUNNER = "No runner available (every runner is offline)";

export function isCmdTarget(v: unknown): v is CmdTarget {
	return v === "auto" || isRunnerId(v);
}

/** At most this many runners in a list the hub sends or takes. */
export const MAX_RUNNERS = 50;

/** Is `v` a list of runner ids, each once? */
export function isRunnerOrder(v: unknown): v is RunnerId[] {
	return (
		Array.isArray(v) &&
		v.length <= MAX_RUNNERS &&
		v.every(isRunnerId) &&
		new Set(v).size === v.length
	);
}

/**
 * One place in the order tickets go by (FOX-178): an agent of a runner. No
 * `agent` = a runner whose agents the hub does not know yet.
 */
export interface AgentRef {
	runner: RunnerId;
	agent?: string;
}

/** The same place in the order (or the same agent). */
export const sameAgent = (a: AgentRef, b: AgentRef): boolean =>
	a.runner === b.runner && a.agent === b.agent;

/** Is `v` a list of agents of runners, each once? */
export function isAgentOrder(v: unknown): v is Required<AgentRef>[] {
	return (
		Array.isArray(v) &&
		v.length <= MAX_RUNNERS * MAX_AGENTS &&
		v.every((a) => isRunnerId(a?.runner) && isAgentId(a.agent)) &&
		new Set(v.map((a) => `${a.runner}/${a.agent}`)).size === v.length
	);
}

export type RunnerFrame =
	/**
	 * First frame after connecting: the runner's key (its identity at the
	 * hub, see runner-auth.ts) and a name hint (RUNNER_NAME, else its host
	 * name: /admin's 核准 prefills it; the owner decides). The hub answers
	 * with a challenge; runnerPub also goes to browsers for device pairing.
	 */
	| {
			t: "hello";
			runnerPub: string;
			protocol: number;
			name?: string;
			/** The commit this runner's code was started from (FOX-68). */
			commit?: string;
	  }
	/** The challenge, signed (signRunnerAuth). Once per connection. */
	| { t: "auth"; sig: string }
	/** To one browser connection, or every browser when `to` is absent. */
	| { t: "send"; to?: string; env: Envelope }
	| TicketOpFrame
	| RunnerStatusFrame
	| GrantCheckedFrame
	| Ping;

/**
 * The runner's answer to a grant.check (FOX-65): no `error` = a paired
 * device of this runner signed it, for this runner and this ticket.
 */
export type GrantCheckedFrame = {
	t: "grant.checked";
	rid: string;
	error?: string;
};

/**
 * What the runner reports about itself, on connect and on every change
 * (and when a quota pause ends). The hub schedules by it and shows it; the
 * runner re-checks on each start.
 */
export type RunnerStatusFrame = {
	t: "status";
	autoStart: boolean;
	quota?: QuotaReport;
	/** The runner's self-check problems (every runner sends it, FOX-59). */
	env?: RunnerEnv;
	/** Tickets whose 驗收 runs or waits its turn on it now (FOX-96; absent = none). */
	accepting?: number[];
	/** Those of `accepting` still waiting for another 驗收 of their repo (FOX-214). */
	acceptQueued?: number[];
	/** It has a Claude cloud task to send tests to (FOX-278, FOX-322); never the task's URL or token. */
	dailyCloud?: true;
	/** Set while it prepares for its machine's shutdown (FOX-262). */
	shutdown?: RunnerShutdown;
	/** Set while it runs an older version than the hub (FOX-416). */
	update?: RunnerUpdate;
	/** Its claude login and work (FOX-105, the Runner tab's card). */
	claude?: RunnerClaude;
	/** Its claude config dir and repo root (FOX-107, shown only). */
	install?: RunnerInstall;
	/** Its claude CLI's version (FOX-223, its card). */
	claudeVersion?: string;
	/** Days it keeps archived sessions (FOX-108, its card; 0 = never cleans). */
	retentionDays?: number;
	/**
	 * Its agents (FOX-177: one AI account login each), in add order. The
	 * top-level `claude` and `quota` are its first agent's (none: no login).
	 */
	agents?: AgentStatus[];
};

/**
 * A runner preparing for its machine's shutdown (FOX-262): `busy` = the
 * turns, accepts and test jobs still running there; 0 = safe to shut down.
 */
export interface RunnerShutdown {
	busy: number;
}

function shutdownOf(v: unknown): RunnerShutdown | undefined {
	const busy = (v as RunnerShutdown | null | undefined)?.busy;
	return Number.isSafeInteger(busy) && (busy as number) >= 0
		? { busy: busy as number }
		: undefined;
}

/**
 * A runner that has not followed the hub's version yet (FOX-416): `busy` =
 * everything it waits for before it updates, 0 = it updates now; `pausing` =
 * the owner had it pause for the update; `failed` = why the last try was
 * refused (never together with `pausing`).
 */
export interface RunnerUpdate {
	busy: number;
	pausing?: true;
	failed?: string;
}

const MAX_UPDATE_REASON = 500;

function updateOf(v: unknown): RunnerUpdate | undefined {
	const busy = shutdownOf(v);
	if (!busy) return;
	const { pausing, failed } = v as RunnerUpdate;
	if (pausing === true) return { ...busy, pausing };
	return typeof failed === "string" && failed
		? { ...busy, failed: failed.slice(0, MAX_UPDATE_REASON) }
		: busy;
}

/** One agent as its runner reports it (FOX-177). */
export interface AgentStatus {
	id: string;
	kind: AgentKind;
	/** Its login and work, as RunnerClaude. */
	claude: RunnerClaude;
	/** Its own quota gate and windows (its account's sessions). */
	quota?: QuotaReport;
	/** Why it cannot run its CLI now (not logged in, …); absent = it can. */
	problem?: string;
	/** The account label the owner gave it (FOX-175); absent = none. */
	label?: string;
	/**
	 * What its sessions cost since the runner started, in USD (FOX-196),
	 * running turns estimated. For the hub only: it measures the account's
	 * 5-hour total with it and passes it to no browser.
	 */
	spent?: number;
}

export const MAX_AGENTS = 20;

/** Well-formed agents of a frame (malformed ones left out), or undefined. */
function agentsOf(v: unknown): AgentStatus[] | undefined {
	if (!Array.isArray(v)) return undefined;
	const out: AgentStatus[] = [];
	for (const a of v.slice(0, MAX_AGENTS)) {
		const o = a as Record<string, unknown> | null;
		if (!isAgentId(o?.id) || !isAgentKind(o.kind)) continue;
		const quota = quotaOf(o.quota);
		out.push({
			id: o.id,
			kind: o.kind,
			claude: claudeOf(o.claude) ?? {},
			...(quota && { quota }),
			...(typeof o.problem === "string" &&
				o.problem && { problem: o.problem.slice(0, MAX_ENV_TEXT) }),
			...(isStr(o.label) && { label: o.label.slice(0, AGENT_LABEL_MAX) }),
			...(finite(o.spent) && o.spent >= 0 && { spent: o.spent }),
		});
	}
	return out;
}

/** What the owner lets one agent do (FOX-177; hub.db, default all on but `art` and `draw`). */
export interface AgentCaps {
	/** Tickets of every kind but art. */
	tickets: boolean;
	chat: boolean;
	/** Art tickets (FOX-176), whatever `tickets` says. */
	art: boolean;
	/** Draws for the art tickets of its runner's agents (FOX-217), whatever `art` says. */
	draw: boolean;
}

/** What an account's whole 5-hour window is worth, in USD at API prices (FOX-196). */
export interface AccountTotal {
	usd: number;
	/** The owner typed it; else the hub measured it. */
	manual: boolean;
}

function accountTotalOf(v: unknown): AccountTotal | undefined {
	const t = v as Record<string, unknown> | null | undefined;
	return finite(t?.usd) && t.usd > 0
		? { usd: t.usd, manual: t.manual === true }
		: undefined;
}

/** One agent as browsers see it (FOX-177). */
export interface AgentView extends AgentStatus {
	caps: AgentCaps;
	/** Where its account's use stops new tickets (FOX-197), in percent. */
	thresholds: StopThresholds;
	/** Its account's 5-hour total (FOX-196); absent = neither measured nor set. */
	total?: AccountTotal;
}

function agentViewsOf(v: unknown): AgentView[] | undefined {
	const agents = agentsOf(v);
	if (!agents || !Array.isArray(v)) return agents && [];
	return agents.map((a) => {
		const raw = (v as Record<string, unknown>[]).find((x) => x?.id === a.id);
		const caps = raw?.caps as Record<string, unknown> | undefined;
		const total = accountTotalOf(raw?.total);
		return {
			...a,
			caps: {
				tickets: caps?.tickets !== false,
				chat: caps?.chat !== false,
				art: caps?.art === true,
				draw: caps?.draw === true,
			},
			thresholds: isStopThresholds(raw?.thresholds)
				? raw.thresholds
				: DEFAULT_STOP_THRESHOLDS,
			...(total && { total }),
		};
	});
}

/**
 * A runner's claude as its Runner tab card shows it (FOX-105): the login
 * (`claude auth status` and the credentials file; `loggedIn` absent = not
 * known), what runs now and its web login flow. Shown only: whether
 * tickets go to it is its self-check's `env.claude`.
 */
export interface RunnerClaude {
	loggedIn?: boolean;
	/** The subscription (max, pro, …). */
	plan?: string;
	/** When the refresh token expires (ms): a login is needed by then. */
	expiresAt?: number;
	/** Sessions mid-turn, waiting on a question or setting up (absent = 0). */
	working?: number;
	/** A `claude auth login` started from the page is waiting for its code. */
	login?: boolean;
	/** Why the last login flow failed (until the next one starts). */
	loginError?: string;
	/**
	 * The account it is logged in to (FOX-107: the credentials'
	 * `accountUuid`): the hub groups quota by it.
	 */
	account?: string;
	/** That account's email, when claude says it (shown only). */
	email?: string;
}

const MAX_PLAN = 40;
const MAX_ACCOUNT = 100;
const MAX_PATH = 500;
const MAX_VERSION = 40;

/**
 * Where a runner keeps its claude config and its repo clones (FOX-107):
 * the machine's install, set in the runner's env file, never by the hub.
 * `…Default`: not set there, so the default (~/.claude, the home dir).
 */
export interface RunnerInstall {
	claudeConfigDir: string;
	repoRoot: string;
	claudeConfigDefault?: true;
	repoRootDefault?: true;
}

/** A well-formed RunnerInstall, or undefined. */
export function installOf(v: unknown): RunnerInstall | undefined {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
	const i = v as Record<string, unknown>;
	if (!isStr(i.claudeConfigDir) || !isStr(i.repoRoot)) return undefined;
	return {
		claudeConfigDir: i.claudeConfigDir.slice(0, MAX_PATH),
		repoRoot: i.repoRoot.slice(0, MAX_PATH),
		...(i.claudeConfigDefault === true && { claudeConfigDefault: true }),
		...(i.repoRootDefault === true && { repoRootDefault: true }),
	};
}

/** The `claudeVersion` field of a frame, left out unless a non-empty string. */
const claudeVersionOf = (v: unknown): { claudeVersion?: string } =>
	typeof v === "string" && v ? { claudeVersion: v.slice(0, MAX_VERSION) } : {};

/** A well-formed RunnerClaude (fields that are not are left out), or undefined. */
export function claudeOf(v: unknown): RunnerClaude | undefined {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
	const c = v as Record<string, unknown>;
	return {
		...(typeof c.loggedIn === "boolean" && { loggedIn: c.loggedIn }),
		...(typeof c.plan === "string" &&
			c.plan && { plan: c.plan.slice(0, MAX_PLAN) }),
		...(finite(c.expiresAt) && c.expiresAt > 0 && { expiresAt: c.expiresAt }),
		...(Number.isSafeInteger(c.working) &&
			(c.working as number) > 0 && { working: c.working as number }),
		...(c.login === true && { login: true }),
		...(typeof c.loginError === "string" &&
			c.loginError && { loginError: c.loginError.slice(0, MAX_ENV_TEXT) }),
		...(isStr(c.account) && { account: c.account.slice(0, MAX_ACCOUNT) }),
		...(isStr(c.email) && { email: c.email.slice(0, MAX_ACCOUNT) }),
	};
}

/** At most this many ticket ids in a status frame's `accepting` (and `acceptQueued`). */
const MAX_ACCEPTING = 50;

/** A list of ticket ids (FOX-96); undefined when there is none or it is malformed. */
function acceptingOf(v: unknown): number[] | undefined {
	if (!Array.isArray(v) || v.length === 0 || v.length > MAX_ACCEPTING)
		return undefined;
	return v.every((n) => Number.isSafeInteger(n) && (n as number) > 0)
		? [...(v as number[])]
		: undefined;
}

/**
 * A runner's self-check. `claude` = why claude is unusable (absent = OK;
 * set = no ticket goes to it); `sandbox` = why it cannot make a sandbox
 * (FOX-316: no ticket, test or weekly check goes to it; plain chats need
 * none); `repos` = repo name → why its clone is
 * unusable (absent / empty = all OK; only those repos stay off it);
 * `migration` = the id of the runner migration that failed at its start
 * (FOX-76; auto-start is paused for that start).
 */
export interface RunnerEnv {
	claude?: string;
	sandbox?: string;
	repos?: Record<string, string>;
	migration?: string;
}

const MAX_ENV_TEXT = 500;

function envOf(v: unknown): RunnerEnv | undefined {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
	const e = v as Record<string, unknown>;
	const out: RunnerEnv = {};
	if (typeof e.claude === "string" && e.claude)
		out.claude = e.claude.slice(0, MAX_ENV_TEXT);
	if (typeof e.sandbox === "string" && e.sandbox)
		out.sandbox = e.sandbox.slice(0, MAX_ENV_TEXT);
	if (typeof e.migration === "string" && e.migration)
		out.migration = e.migration.slice(0, MAX_ENV_TEXT);
	if (
		typeof e.repos === "object" &&
		e.repos !== null &&
		!Array.isArray(e.repos)
	) {
		const repos: Record<string, string> = {};
		for (const [k, r] of Object.entries(e.repos).slice(0, 50))
			if (k && k.length <= 200 && typeof r === "string" && r)
				repos[k] = r.slice(0, MAX_ENV_TEXT);
		if (Object.keys(repos).length) out.repos = repos;
	}
	return out;
}

/**
 * The runners not revoked, in the owner's order, then any it does not
 * place (FOX-106: what every list of runners on the page shows).
 */
export function runnersInOrder<R extends { id: RunnerId; revoked?: boolean }>(
	runners: readonly R[],
	order: readonly RunnerId[],
): R[] {
	const rank = (id: RunnerId) => {
		const i = order.indexOf(id);
		return i < 0 ? order.length : i;
	};
	return runners
		.filter((r) => !r.revoked)
		.toSorted((a, b) => rank(a.id) - rank(b.id));
}

/** One runner as browsers are told about it (shown, not trusted). */
export interface RunnerView {
	id: RunnerId;
	/** Its pairing record's name (the owner's). */
	name: string;
	online: boolean;
	/** Revoked (FOX-106): kept only so its tickets can name it; never online. */
	revoked?: boolean;
	/** Its runner key while online (the page pins it on first sight, #44). */
	runnerPub?: string;
	autoStart?: boolean;
	quota?: QuotaReport;
	/** Its self-check problems (`{}` = it ran and passed). */
	env?: RunnerEnv;
	/** Online but waiting for a runner earlier in the order (FOX-56). */
	standby?: RunnerStandby;
	/** Tickets whose 驗收 runs or waits its turn on it now, as it last said (FOX-96). */
	accepting?: number[];
	/** Those of `accepting` still waiting for another 驗收 of their repo (FOX-214). */
	acceptQueued?: number[];
	/** Set while it prepares for its machine's shutdown, online only (FOX-262). */
	shutdown?: RunnerShutdown;
	/** Set while it runs an older version than the hub, online only (FOX-416). */
	update?: RunnerUpdate;
	/** The hub can send tests to its Claude cloud task now: online, no shutdown ahead (FOX-322). */
	dailyCloud?: true;
	/** Its claude (FOX-105); offline: the last known login. */
	claude?: RunnerClaude;
	/** Its claude config dir and repo root while online (FOX-107). */
	install?: RunnerInstall;
	/** Its claude CLI's version while online (FOX-223). */
	claudeVersion?: string;
	/** Tickets it may run at once (FOX-54). */
	limit: number;
	/** What the owner lets it take (FOX-121). */
	caps: RunnerCaps;
	/** Repos the owner turned off for it (FOX-149); absent = it handles every repo. */
	repoOff?: string[];
	/** Days it keeps archived sessions, as it last said while online (FOX-108). */
	retentionDays?: number;
	/** Its agents (FOX-177), in add order; offline: the last known. */
	agents: AgentView[];
}

/**
 * A runner is online but takes no ticket without ranOn yet (FOX-56): `for`
 * went offline `offMs` ago (hub clock, when the frame was sent) and this
 * runner takes over once that reaches `graceMs`.
 */
export interface RunnerStandby {
	for: RunnerId;
	offMs: number;
	graceMs: number;
}

function standbyOf(v: unknown): RunnerStandby | undefined {
	if (typeof v !== "object" || v === null) return undefined;
	const s = v as Record<string, unknown>;
	return isRunnerId(s.for) &&
		finite(s.offMs) &&
		s.offMs >= 0 &&
		finite(s.graceMs) &&
		s.graceMs > 0
		? { for: s.for, offMs: s.offMs, graceMs: s.graceMs }
		: undefined;
}

/** A list of repo names (FOX-149); none, or not one, = undefined. */
export function repoOffOf(v: unknown): string[] | undefined {
	if (!Array.isArray(v)) return undefined;
	const out = v.filter(
		(n): n is string => typeof n === "string" && n.length > 0,
	);
	return out.length ? out.slice(0, 200) : undefined;
}

function viewOf(v: unknown): RunnerView | undefined {
	if (typeof v !== "object" || v === null) return undefined;
	const p = v as Record<string, unknown>;
	if (
		!isRunnerId(p.id) ||
		typeof p.name !== "string" ||
		!p.name ||
		typeof p.online !== "boolean" ||
		!isRunnerLimit(p.limit)
	)
		return undefined;
	const quota = quotaOf(p.quota);
	const env = envOf(p.env);
	const standby = standbyOf(p.standby);
	const accepting = acceptingOf(p.accepting);
	const acceptQueued = acceptingOf(p.acceptQueued);
	const shutdown = shutdownOf(p.shutdown);
	const update = updateOf(p.update);
	const claude = claudeOf(p.claude);
	const install = installOf(p.install);
	const repoOff = repoOffOf(p.repoOff);
	return {
		id: p.id,
		name: p.name.slice(0, 64),
		online: p.online,
		...(p.revoked === true && { revoked: true }),
		...(isStr(p.runnerPub) && { runnerPub: p.runnerPub }),
		...(typeof p.autoStart === "boolean" && { autoStart: p.autoStart }),
		...(quota && { quota }),
		...(env && { env }),
		...(standby && { standby }),
		...(accepting && { accepting }),
		...(acceptQueued && { acceptQueued }),
		...(shutdown && { shutdown }),
		...(update && { update }),
		...(claude && { claude }),
		...(install && { install }),
		...claudeVersionOf(p.claudeVersion),
		limit: p.limit,
		caps: capsOf(p.caps),
		...(repoOff && { repoOff }),
		...(isRetentionDays(p.retentionDays) && {
			retentionDays: p.retentionDays,
		}),
		agents: agentViewsOf(p.agents) ?? [],
	};
}

/**
 * The runner's quota gate. Not ok = no new ticket auto-starts until
 * `resetsAt` (ms since epoch). `reason`: a window name over its threshold,
 * "rejected" (claude refused a turn), or "resume" (an interrupted manager
 * is resumed then). `windows` (FOX-43): each window claude last
 * reported (five_hour, seven_day, …), shown in the header; not used to
 * schedule.
 */
export type QuotaReport = {
	ok: boolean;
	resetsAt?: number;
	reason?: string;
	windows?: Record<string, QuotaWindow>;
	/**
	 * The account's thresholds per window as shares (FOX-54, FOX-197): filled
	 * in by the hub (accountQuota) for the 5-hour estimate, never by a runner.
	 */
	thresholds?: Record<string, number>;
	/** The account's 5-hour total in USD (FOX-196), filled in by the hub likewise. */
	fiveHourTotal?: number;
	/**
	 * While a window is `rejected` (claude refused a turn): the latest such
	 * window's reset (FOX-120: the only use block a 續工 waits for, whatever
	 * `reason` names).
	 */
	rejectedUntil?: number;
};

/** One rate-limit window: utilization 0..1, resetsAt ms since epoch. */
export type QuotaWindow = { utilization: number; resetsAt: number };

const MAX_WINDOWS = 20;

/** Per-window values of a frame: at most MAX_WINDOWS, names 1–40 chars, each kept by `pick`. */
function perWindow<T>(
	v: unknown,
	pick: (x: unknown) => T | undefined,
): Record<string, T> | undefined {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
	const out: Record<string, T> = {};
	for (const [name, x] of Object.entries(v).slice(0, MAX_WINDOWS)) {
		if (!name || name.length > 40 || name === "__proto__") continue;
		const kept = pick(x);
		if (kept !== undefined) out[name] = kept;
	}
	return Object.keys(out).length ? out : undefined;
}

const finite = (v: unknown): v is number =>
	typeof v === "number" && Number.isFinite(v);

const windowsOf = (v: unknown) =>
	perWindow<QuotaWindow>(v, (w) => {
		const o = w as Record<string, unknown> | null;
		return finite(o?.utilization) && o.utilization >= 0 && finite(o.resetsAt)
			? { utilization: o.utilization, resetsAt: o.resetsAt }
			: undefined;
	});

const thresholdsOf = (v: unknown) =>
	perWindow<number>(v, (t) => (finite(t) && t > 0 ? t : undefined));

function quotaOf(v: unknown): QuotaReport | undefined {
	if (typeof v !== "object" || v === null) return undefined;
	const q = v as Record<string, unknown>;
	if (typeof q.ok !== "boolean") return undefined;
	const windows = windowsOf(q.windows);
	const thresholds = thresholdsOf(q.thresholds);
	return {
		ok: q.ok,
		...(Number.isFinite(q.resetsAt) && { resetsAt: q.resetsAt as number }),
		...(typeof q.reason === "string" &&
			q.reason.length <= 40 && { reason: q.reason }),
		...(windows && { windows }),
		...(thresholds && { thresholds }),
		...(finite(q.fiveHourTotal) &&
			q.fiveHourTotal > 0 && { fiveHourTotal: q.fiveHourTotal }),
		...(Number.isFinite(q.rejectedUntil) && {
			rejectedUntil: q.rejectedUntil as number,
		}),
	};
}

/**
 * A session bound to a ticket reports through the runner. Unsigned: the hub
 * trusts a paired runner connection (one that signed its challenge) for
 * ticket data, which lives on the hub, not for commands.
 */
export type TicketOpFrame = {
	t: "ticket";
	/** Request id, echoed in ticket.result. */
	rid: string;
	/**
	 * Absent only for `draft.create` (a planner's new draft has no id yet),
	 * `planner.closed` (the runner's: a planner session was closed),
	 * `planner.drafts` (the runner's: a planner's drafts still open, FOX-195),
	 * `planner.usage` (the runner's: a planner's absolute usage, FOX-98),
	 * `session.stops` (the runner's: its ticket sessions stopped by an error, FOX-357),
	 * `reviews` (the runner's: review tickets of a repo, #34), a planner's
	 * `list` (FOX-109; a ticket session's names its own ticket),
	 * `daily.result` (the runner's: a daily full test's record, FOX-70),
	 * `repo.propose` (a deploy script session's proposal, FOX-131) and
	 * `concept.create` / `concept.update` / `concept.goal` (a concept
	 * discussion's, FOX-138) and `concept.show` / `concept.list` (a planner's
	 * too, FOX-215), as is `concept.ref {action}` (FOX-272: show, add, edit).
	 */
	ticket?: number;
	session: string;
	op: string;
	args: Record<string, unknown>;
};

/** Keepalive (see keepalive.ts). Clients ping; the hub answers the same socket. */
export type Ping = { t: "ping" };
export type Pong = { t: "pong" };

export type HubToRunnerFrame =
	| { t: "cmd"; conn: string; env: Envelope }
	| TicketResultFrame
	| StartTicketFrame
	| DailyTestFrame
	| WeeklyCheckFrame
	| CancelledTicketFrame
	| PlannedFrame
	| ReposFrame
	| DevicesFrame
	| ThresholdsFrame
	| GrantCheckFrame
	| TestJobFrame
	| DeployJobFrame
	| DeployStateFrame
	| ChallengeFrame
	| AuthStateFrame
	| Pong;

/**
 * The hub asks the runner a reassign names to check the owner's grant
 * (FOX-65): the hub has no device keys. Only a check; nothing is spent or
 * started. `ticket` is the ticket as the hub has it.
 */
export type GrantCheckFrame = {
	t: "grant.check";
	rid: string;
	ticket: Ticket;
	grant: unknown;
};

/**
 * A test job (FOX-122) the hub hands to a runner with that capability and a
 * free test slot. Unsigned: the runner checks `authorization` (the
 * ticket's stored owner grant) against its own devices.json and the ticket,
 * and that `commit` is what fox-sync's `refs/fox/test/<job>` holds,
 * before it fetches or runs anything; it answers with runner op
 * `test.result {job, result | error}`. With `cloud` it does not run the job
 * itself but, after the same checks, sends it to its Claude cloud task
 * (FOX-322) and answers with what came back.
 */
export type TestJobFrame = {
	t: "test.job";
	job: string;
	ticket: number;
	repo: string;
	commit: string;
	kind: TestKind;
	files?: string[];
	cloud?: true;
	authorization: unknown;
};

/**
 * Runner `from` accepted `ticket` and asks this one, which the repo's signed
 * settings name (`deployOn`), to deploy. The hub only passes it on: this
 * runner checks the settings itself and that `commit` is on fox-sync's base,
 * and deploys that base. Asked again with the same `job` until it is over.
 * It answers with op `deploy.state`.
 */
export type DeployJobFrame = {
	t: "deploy.job";
	job: string;
	ticket: number;
	repo: string;
	commit: string;
	from: RunnerId;
};

/** What runner `from` says of deploy `job` this one asked for: running, or over (`ok`). */
export type DeployStateFrame = {
	t: "deploy.state";
	job: string;
	from: RunnerId;
	ok?: boolean;
	text?: string;
};

/** Sign this nonce to prove you hold the key from hello. */
export type ChallengeFrame = { t: "challenge"; nonce: string };

/**
 * The hub accepted the signature: `paired` = its pairing record is
 * approved (`id` is that record's runner id, `name` its name); `pending`
 * = unknown key, waiting for the owner in /admin (no start, no cmd, ticket
 * ops refused). The runner logs it, takes `id` as its own (the runner id
 * tickets and grants name) and reports its status once paired.
 */
export type AuthStateFrame = {
	t: "auth.state";
	state: "paired" | "pending";
	id?: RunnerId;
	name?: string;
	/**
	 * The commit the hub runs (FOX-68): a runner whose code is older moves
	 * its runner checkout there from fox-sync and restarts, once idle.
	 */
	hubCommit?: string;
};

/**
 * The hub's scheduler: "start ticket N now". Unsigned on purpose: the hub
 * decides only when. The runner starts it only with auto-start on and a
 * valid stored authorization. There is no hub frame that sends to or
 * resumes a session; anything else unsigned is dropped by the parser.
 */
export type StartTicketFrame = {
	t: "start";
	ticket: number;
	/**
	 * A 續工 (FOX-120, `resumesWork`): the runner's own gate holds it only
	 * while a window is rejected.
	 */
	resume?: true;
	/** The agent to run it with (FOX-177); absent = the ticket's, else the first. */
	agent?: string;
};

/**
 * The hub's daily timer (FOX-70): "run the daily full test of `repo` now".
 * Unsigned like `start`: the hub decides only when. The runner takes the
 * commit from its own fetch of fox-sync and runs the repo's own committed
 * test scripts; `last` (the commit of the repo's newest record) only lets
 * it skip a main that has not moved. `cloud`: send it to this runner's Claude
 * cloud task instead of running it here (FOX-322).
 */
export type DailyTestFrame = {
	t: "daily";
	repo: string;
	last?: string;
	cloud?: true;
};

/**
 * The hub's weekly timer (FOX-261): "open the weekly check on `repo` now".
 * `config` is the owner's signed settings (shared/src/weekly.ts), passed on
 * whatever it is: the runner checks it itself and says why it refuses.
 */
export type WeeklyCheckFrame = { t: "weekly"; repo: string; config: unknown };

/**
 * FOX-102: "ticket N was cancelled", to the runner it ran on. Unsigned like
 * `start`: only a hint. The runner reads the ticket back and cleans up
 * after it (sessions, worktrees, branches) only if the hub has it cancelled.
 */
export type CancelledTicketFrame = { t: "cancelled"; ticket: number };

/**
 * FOX-195: "the owner approved or cancelled a draft session N created", to
 * every runner (the hub does not know which one has the session). Unsigned:
 * only a hint. The runner that has it, and only if it is a planner, asks the
 * hub for its open drafts (op `planner.drafts`) and ends its idle claude
 * when none is left.
 */
export type PlannedFrame = { t: "planned"; session: string };

/**
 * FOX-128: the hub's repo list, names and paths only, sent once a runner is
 * paired and again on every change. Unsigned: it only says where tickets'
 * repos are; before cloning one or running its deploy script the runner
 * reads its settings with op `repo` and checks the owner's signature.
 */
export type ReposFrame = {
	t: "repos";
	repos: { name: string; path: string }[];
};

/**
 * FOX-197: every account's stop thresholds the owner set (the others have
 * the defaults), sent just before a runner is told it is paired and again
 * on every change, so its own gate always judges like the hub's.
 */
export type ThresholdsFrame = {
	t: "thresholds";
	accounts: AccountThresholds[];
};

export type AccountThresholds = StopThresholds & { account: string };

/**
 * One signed version of the shared device list: all of them once a runner is
 * paired, each new one as it is made. The runner checks each itself.
 */
export type DevicesFrame = { t: "devices"; list: DeviceList };

/** Most repos a list frame carries. */
export const MAX_REPOS = 500;

export type TicketResultFrame = {
	t: "ticket.result";
	rid: string;
	ok: boolean;
	result?: unknown;
	error?: string;
};

export type BrowserFrame = { t: "cmd"; env: Envelope; to?: CmdTarget } | Ping;

export type HubToBrowserFrame =
	| {
			t: "runner";
			/** Every runner with a pairing record, revoked ones included (FOX-106). */
			runners: RunnerView[];
			/**
			 * The first runner online in the owner's order that takes new
			 * chats (FOX-44, FOX-121): where the page sends, and signs, a new
			 * session. Absent: none online.
			 */
			pick?: RunnerId;
			/** The owner's runner order (new chats, the test queue). */
			order: RunnerId[];
			/** The owner's agent order (FOX-178): where a ticket without ranOn goes. */
			agentOrder: Required<AgentRef>[];
	  }
	| { t: "evt"; env: Envelope }
	/**
	 * The hub could not deliver the command `re` (an envelope id): no
	 * runner to take it. Unsigned, so it can only fail a pending command.
	 */
	| { t: "cmd.error"; re: string; error: string }
	/** A ticket changed; reload it over HTTP. */
	| { t: "tickets"; id: number }
	/** The pending / paired runner list changed; reload /admin/api/runners. */
	| { t: "runners" }
	/** The repo list changed (FOX-128); reload /admin/api/repos. */
	| { t: "repos" }
	/** The device list or the join requests changed; reload /admin/api/devices. */
	| { t: "devices" }
	/** A concept changed (FOX-138); reload /admin/api/concepts. */
	| { t: "concepts" }
	| Pong;

/** Per-frame cap. claude output lines can be big, but not this big. */
export const MAX_FRAME = 1_000_000;
/**
 * Largest claude event the runner sends on (JSON bytes), so its envelope
 * still fits MAX_FRAME. Only a line with images gets past the runner's
 * per-line cap up to this (FOX-15).
 */
export const MAX_EVENT = MAX_FRAME - 100_000;
/** What the hub adds to a browser frame on the way to the runner (its connection id). */
export const RELAY_SLACK = 1000;

function obj(raw: string): Record<string, unknown> | undefined {
	if (raw.length > MAX_FRAME) return undefined;
	try {
		const v = JSON.parse(raw);
		return typeof v === "object" && v !== null && !Array.isArray(v)
			? v
			: undefined;
	} catch {
		return undefined;
	}
}

const isStr = (v: unknown): v is string =>
	typeof v === "string" && v.length > 0 && v.length <= 200;

/** A full git commit id (sha-1 or sha-256). */
export const isCommit = (v: unknown): v is string =>
	typeof v === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(v);

/** What only the triage session of a repo does to its followups (FOX-362). */
export const TRIAGE_OPS: readonly string[] = [
	"followup.fixed",
	"followup.grade",
	"followup.merge",
];

/** Ticket ops that name no ticket. */
const TICKETLESS_OPS = [
	...TRIAGE_OPS,
	"artifact.checked",
	"artifact.paths",
	"draft.create",
	"repo",
	"repo.propose",
	"concept.create",
	"concept.goal",
	"concept.list",
	"concept.ref",
	"concept.show",
	"concept.update",
	"planner.closed",
	"planner.drafts",
	"planner.usage",
	"session.stops",
	"reviews",
	"squashes",
	"daily.result",
	"weekly.opened",
	"weekly.ended",
	"deploy.state",
	"draw.agents",
	"test.result",
	"test.running",
];

export function parseRunnerFrame(raw: string): RunnerFrame | undefined {
	const f = obj(raw);
	if (f?.t === "ping") return { t: "ping" };
	if (f?.t === "hello" && isStr(f.runnerPub) && typeof f.protocol === "number")
		return {
			t: "hello",
			runnerPub: f.runnerPub,
			protocol: f.protocol,
			...(typeof f.name === "string" &&
				f.name.trim() && { name: f.name.trim().slice(0, 64) }),
			...(isCommit(f.commit) && { commit: f.commit }),
		};
	if (f?.t === "auth" && isStr(f.sig)) return { t: "auth", sig: f.sig };
	if (
		f?.t === "ticket" &&
		isStr(f.rid) &&
		isStr(f.session) &&
		isStr(f.op) &&
		// FOX-109: a planner's `list` names no ticket, a ticket session's its own.
		(f.op === "list" || f.op === "followup.list"
			? f.ticket === undefined || Number.isSafeInteger(f.ticket)
			: TICKETLESS_OPS.includes(f.op)
				? f.ticket === undefined
				: Number.isSafeInteger(f.ticket)) &&
		typeof f.args === "object" &&
		f.args !== null &&
		!Array.isArray(f.args)
	)
		return {
			t: "ticket",
			rid: f.rid,
			...(f.ticket !== undefined && { ticket: f.ticket as number }),
			session: f.session,
			op: f.op,
			args: f.args as Record<string, unknown>,
		};
	if (f?.t === "status" && typeof f.autoStart === "boolean") {
		const quota = quotaOf(f.quota);
		const env = envOf(f.env);
		const accepting = acceptingOf(f.accepting);
		const acceptQueued = acceptingOf(f.acceptQueued);
		const shutdown = shutdownOf(f.shutdown);
		const update = updateOf(f.update);
		const claude = claudeOf(f.claude);
		const install = installOf(f.install);
		const agents = agentsOf(f.agents);
		return {
			t: "status",
			...(agents && { agents }),
			autoStart: f.autoStart,
			...(quota && { quota }),
			...(env && { env }),
			...(accepting && { accepting }),
			...(acceptQueued && { acceptQueued }),
			...(f.dailyCloud === true && { dailyCloud: true as const }),
			...(shutdown && { shutdown }),
			...(update && { update }),
			...(claude && { claude }),
			...(install && { install }),
			...claudeVersionOf(f.claudeVersion),
			...(isRetentionDays(f.retentionDays) && {
				retentionDays: f.retentionDays,
			}),
		};
	}
	if (f?.t === "grant.checked" && isStr(f.rid))
		return {
			t: "grant.checked",
			rid: f.rid,
			...(typeof f.error === "string" && { error: f.error.slice(0, 500) }),
		};
	if (
		f?.t === "send" &&
		isEnvelope(f.env) &&
		(f.to === undefined || isStr(f.to))
	)
		return f.to === undefined
			? { t: "send", env: f.env }
			: { t: "send", to: f.to, env: f.env };
	return undefined;
}

export function parseHubToRunnerFrame(
	raw: string,
): HubToRunnerFrame | undefined {
	const f = obj(raw);
	if (f?.t === "pong") return { t: "pong" };
	if (f?.t === "cmd" && isStr(f.conn) && isEnvelope(f.env))
		return { t: "cmd", conn: f.conn, env: f.env };
	if (
		f?.t === "start" &&
		Number.isSafeInteger(f.ticket) &&
		(f.ticket as number) > 0
	)
		return {
			t: "start",
			ticket: f.ticket as number,
			...(f.resume === true && { resume: true }),
			...(isAgentId(f.agent) && { agent: f.agent }),
		};
	if (
		f?.t === "cancelled" &&
		Number.isSafeInteger(f.ticket) &&
		(f.ticket as number) > 0
	)
		return { t: "cancelled", ticket: f.ticket as number };
	if (f?.t === "devices" && isDeviceList(f.list))
		return { t: "devices", list: f.list };
	if (f?.t === "planned" && isStr(f.session))
		return { t: "planned", session: f.session };
	if (
		f?.t === "repos" &&
		Array.isArray(f.repos) &&
		f.repos.length <= MAX_REPOS &&
		f.repos.every(
			(r) => isStr(r?.name) && typeof r.path === "string" && r.path.length > 0,
		)
	)
		return {
			t: "repos",
			repos: (f.repos as { name: string; path: string }[]).map((r) => ({
				name: r.name,
				path: r.path,
			})),
		};
	if (
		f?.t === "thresholds" &&
		Array.isArray(f.accounts) &&
		f.accounts.every((a) => isStr(a?.account) && isStopThresholds(a))
	)
		return {
			t: "thresholds",
			accounts: (f.accounts as AccountThresholds[]).map((a) => ({
				account: a.account,
				five_hour: a.five_hour,
				seven_day: a.seven_day,
			})),
		};
	if (f?.t === "daily" && isStr(f.repo) && f.repo.length <= 200)
		return {
			t: "daily",
			repo: f.repo,
			...(isCommit(f.last) && { last: f.last }),
			...(f.cloud === true && { cloud: true as const }),
		};
	if (f?.t === "weekly" && isStr(f.repo) && f.repo.length <= 200)
		return { t: "weekly", repo: f.repo, config: f.config };
	if (f?.t === "challenge" && isStr(f.nonce))
		return { t: "challenge", nonce: f.nonce };
	if (
		f?.t === "grant.check" &&
		isStr(f.rid) &&
		typeof f.ticket === "object" &&
		f.ticket !== null &&
		Number.isSafeInteger((f.ticket as { id?: unknown }).id)
	)
		return {
			t: "grant.check",
			rid: f.rid,
			ticket: f.ticket as Ticket,
			grant: f.grant,
		};
	if (
		f?.t === "test.job" &&
		isSessionId(f.job) &&
		Number.isSafeInteger(f.ticket) &&
		(f.ticket as number) > 0 &&
		isStr(f.repo) &&
		isCommit(f.commit) &&
		isTestKind(f.kind) &&
		(f.files === undefined || isTestFiles(f.files))
	)
		return {
			t: "test.job",
			job: f.job,
			ticket: f.ticket as number,
			repo: f.repo,
			commit: f.commit,
			kind: f.kind,
			...(f.files !== undefined && { files: f.files }),
			...(f.cloud === true && { cloud: true as const }),
			authorization: f.authorization,
		};
	if (
		f?.t === "deploy.job" &&
		isSessionId(f.job) &&
		Number.isSafeInteger(f.ticket) &&
		(f.ticket as number) > 0 &&
		isStr(f.repo) &&
		isCommit(f.commit) &&
		isRunnerId(f.from)
	)
		return {
			t: "deploy.job",
			job: f.job,
			ticket: f.ticket as number,
			repo: f.repo,
			commit: f.commit,
			from: f.from,
		};
	if (f?.t === "deploy.state" && isSessionId(f.job) && isRunnerId(f.from))
		return {
			t: "deploy.state",
			job: f.job,
			from: f.from,
			...(typeof f.ok === "boolean" && { ok: f.ok }),
			...(typeof f.text === "string" && { text: f.text }),
		};
	if (f?.t === "auth.state" && (f.state === "paired" || f.state === "pending"))
		return {
			t: "auth.state",
			state: f.state,
			...(isRunnerId(f.id) && { id: f.id }),
			...(typeof f.name === "string" && { name: f.name.slice(0, 64) }),
			...(isCommit(f.hubCommit) && { hubCommit: f.hubCommit }),
		};
	if (f?.t === "ticket.result" && isStr(f.rid) && typeof f.ok === "boolean")
		return {
			t: "ticket.result",
			rid: f.rid,
			ok: f.ok,
			...(f.result !== undefined && { result: f.result }),
			...(typeof f.error === "string" && { error: f.error }),
		};
	return undefined;
}

export function parseBrowserFrame(raw: string): BrowserFrame | undefined {
	const f = obj(raw);
	if (f?.t === "ping") return { t: "ping" };
	if (f?.t === "cmd" && isEnvelope(f.env)) {
		if (f.to !== undefined && !isCmdTarget(f.to)) return undefined;
		return {
			t: "cmd",
			env: f.env,
			...(f.to !== undefined && { to: f.to }),
		};
	}
	return undefined;
}

export function parseHubToBrowserFrame(
	raw: string,
): HubToBrowserFrame | undefined {
	const f = obj(raw);
	if (f?.t === "pong") return { t: "pong" };
	if (
		f?.t === "runner" &&
		Array.isArray(f.runners) &&
		f.runners.length <= MAX_RUNNERS &&
		isRunnerOrder(f.order) &&
		isAgentOrder(f.agentOrder)
	) {
		const runners = f.runners.map(viewOf);
		if (!runners.every((r) => r !== undefined)) return undefined;
		return {
			t: "runner",
			runners: runners as RunnerView[],
			...(isRunnerId(f.pick) && { pick: f.pick }),
			order: [...f.order],
			agentOrder: f.agentOrder.map(({ runner, agent }) => ({ runner, agent })),
		};
	}
	if (f?.t === "evt" && isEnvelope(f.env)) return { t: "evt", env: f.env };
	if (f?.t === "cmd.error" && isStr(f.re) && typeof f.error === "string")
		return { t: "cmd.error", re: f.re, error: f.error.slice(0, 500) };
	if (f?.t === "tickets" && Number.isSafeInteger(f.id))
		return { t: "tickets", id: f.id as number };
	if (f?.t === "runners") return { t: "runners" };
	if (f?.t === "repos") return { t: "repos" };
	if (f?.t === "devices") return { t: "devices" };
	if (f?.t === "concepts") return { t: "concepts" };
	return undefined;
}
