import { type ChildProcess, spawn } from "node:child_process";
import {
	createReadStream,
	existsSync,
	readFileSync,
	type Stats,
} from "node:fs";
import {
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
	type AgentKind,
	addTokens,
	type ConceptAt,
	type ConceptRef,
	type ContextStats,
	type ErrorStop,
	type ImageAttachment,
	type InspectItem,
	isSessionId,
	isSlashCommand,
	outgoingText,
	resultError,
	type SessionAnswer,
	type SessionClosed,
	type SessionHistory,
	type SessionInfo,
	type SessionUsage,
	type Squash,
	type TicketKind,
	type TicketStop,
	TOKEN_KEYS,
	type Tokens,
	type UsageRole,
	type Weight,
	zeroTokens,
} from "@fox/shared";
import {
	ActivityTracker,
	leftQueue,
	startsCommand,
	startsTurn,
} from "./activity.ts";
import { expiredGroups } from "./cleanup.ts";
import { fitImages } from "./event-images.ts";
import {
	ART_PLUGIN,
	conceptRules,
	deployScriptRules,
	drafterPrompt,
	EDIT_TOOLS,
	hashToken,
	LANGUAGE_RULE,
	managerPrompt,
	newToken,
	plainRules,
	plannerPrompt,
	RUNNER_BIN,
	reportRules,
	triageRules,
	weeklyRules,
	workerTicketPrompt,
} from "./manager.ts";
import { modelArgs, type SessionUse } from "./models.ts";
import { SEALED_TEXT } from "./quota.ts";
import {
	type Box,
	type Boxed,
	removeTree,
	type Sandbox,
	watchSettings,
} from "./sandbox.ts";
import { shellQuote } from "./shell.ts";
import { ensurePrivateDir, readJson, writePrivate } from "./store.ts";
import { writeTicketPlugin } from "./ticket-prompt.ts";
import { referenceFile, type SpecAgain } from "./ticket-run.ts";
import {
	addWorktree,
	discardWorktree,
	dropWorktreeDir,
	removeWorktree,
	runSetup,
	SETUP_SCRIPT,
	type Worktree,
	worktreeStatus,
} from "./worktree.ts";

export interface ClaudeCommand {
	/** Executable, `claude` in production. */
	bin: string;
	/** Prepended before the claude flags (tests run a fake through node). */
	prefixArgs?: string[];
	/** Set on every claude it runs (FOX-107: the runner's own CLAUDE_CONFIG_DIR). */
	env?: Readonly<Record<string, string>>;
	/** The kind of agent it is; absent = claude. Grok (the adapter) takes no --settings, so its plain sessions do not ask before an edit (FOX-254). */
	kind?: AgentKind;
	/** Called before each run: puts back what a sandboxed session may have changed in its config dir (FOX-316). */
	guard?: () => void;
}

export interface SessionEvents {
	/** A claude process begins; `cost` = the total_cost_usd its session last reported (0: none). */
	spawned?(sessionId: string, cost: number): void;
	event(sessionId: string, seq: number, event: unknown): void;
	/** `cut`: it exited in the middle of a turn, not ended by this runner. */
	exit(
		sessionId: string,
		code: number | null,
		signal: string | null,
		cut: boolean,
	): void;
	/** A session stopped by an error has a new turn. */
	goesOn?(): void;
	/** The runner's own message `text` could not be sent: its claude did not start. */
	notSent?(sessionId: string, text: string, reason: string): void;
	/** Its claude did not start after the worktree setup; `again` tries that once more (see #openAgain). */
	notOpened?(
		sessionId: string,
		reason: string,
		again: () => Promise<boolean>,
	): void;
	/** What list() says about the session changed: a turn began or ended, a question came or went, setup ended. */
	state?(sessionId: string): void;
}

export interface SessionLimits {
	/** A stream-json line longer than this is replaced by a `truncated` marker. Keeps every frame under the hub's cap. */
	maxLineBytes?: number;
	/** Approximate bytes of events per session.history page. */
	historyBytes?: number;
	log?: (msg: string) => void;
	/** The squash commits the hub knows for the repo at a path. */
	squashes?: (repoDir: string) => Promise<Squash[]>;
	/** How long interrupt / withdraw wait for claude's control_response. */
	controlTimeoutMs?: number;
	/** What ticket sessions, the weekly check and setup scripts run in. */
	sandbox: Sandbox;
}

/** See Meta.spec. */
interface SpecSent {
	hash: string;
	at: number;
}

interface Meta {
	id: string;
	cwd: string;
	pid?: number;
	createdAt: string;
	title: string;
	worktree?: Worktree;
	/** A manager: runs in a scratch dir and drives workers through the CLI. */
	manager?: {
		/** Project dir it reads (--add-dir) and workers default to. */
		repoDir: string;
		/** SHA-256 of the token its current claude was given. */
		tokenHash?: string;
	};
	/** A planner: runs in a scratch dir, drafts tickets, does no work. */
	planner?: {
		/** The weekly check's planner (FOX-261): nobody watches it; see weeklyRules. */
		weekly?: true;
		/** Project dir it reads (--add-dir) and drafts default to. */
		repoDir: string;
		/**
		 * Set by some planners before FOX-59 only (the repo's listed path, its
		 * identity in lists and drafts); new planners have none.
		 */
		repo?: string;
		/** The concept (id) it was started from: its drafts link to it (FOX-215). */
		concept?: number;
		/**
		 * The version of it the session last read or wrote (FOX-235). None (a
		 * planner from before): its first save is refused until it reads it.
		 */
		conceptRev?: number;
	};
	/**
	 * The version of each ref of its concept the session last read or wrote
	 * (FOX-272), by id: an edit is based on that one.
	 */
	refRevs?: Record<string, number>;
	/**
	 * Opened with "Write with agent" (FOX-131): reads the repo from a scratch
	 * dir like a planner and may propose that repo's deploy script.
	 */
	deployScript?: {
		/** The repo by its name on the repo list. */
		repo: string;
		/** Its clone here (--add-dir). */
		repoDir: string;
	};
	/**
	 * Opened with "Triage" (FOX-362): sorts out the followups of the listed
	 * repo `repo`, whose clone here it reads from a scratch dir.
	 */
	triage?: { repo: string; repoDir: string };
	/** Opened with Ask on a report: an empty folder and REPORT_ARGS, resumed too. */
	report?: true;
	/**
	 * Opened in the Concepts tab (FOX-138): the one concept it may record and
	 * the version it last read; no id until it has recorded its first.
	 */
	concept?: ConceptRef;
	/** Manager session that created this worker. */
	parent?: string;
	/** Quick Brown Fox ticket this session works on (a manager's workers inherit it). */
	ticket?: number;
	/** The ticket's weight (ticket sessions): sets the review effort in its prompt. */
	weight?: Weight;
	/** The ticket's kind (ticket sessions, FOX-104): picks the flow in its prompt; absent = feature. */
	kind?: TicketKind;
	/** The ticket's repo, by its name on the repo list (ticket sessions, FOX-133): said in its prompt. */
	repo?: string;
	/**
	 * FOX-177: the agent (AI account login) its claude runs with; a worker
	 * inherits its manager's. Absent = from before agents: the first one.
	 */
	agent?: string;
	/**
	 * Id of the owner's start authorization this ticket session was started with
	 * (TicketStarts.startTicket). Only such a session is ever resumed after a
	 * rate limit.
	 */
	authorization?: string;
	/** What the owner typed for the manual Start that made this ticket session. */
	startText?: string;
	/**
	 * The whole spec the ticket session was last sent (FOX-291): its hash, and
	 * out.jsonl's size before it. Absent = from before that was kept.
	 */
	spec?: SpecSent;
	/** SHA-256 of the token the live claude was given (managers, ticket sessions). */
	tokenHash?: string;
	/** The worktree setup script was started and claude not yet. */
	setupPending?: boolean;
	/** When the last `result` arrived (ISO, the runner's clock). */
	doneAt?: string;
	/** out.jsonl's size then: anything a runner tailed ends here. */
	doneSize?: number;
	/** Its last turn was stopped by an error (FOX-357); until the next one starts. */
	stopped?: ErrorStop;
	/** The runner's own message that could not be sent (FOX-370); until the next turn starts. */
	unsent?: string;
	/** The runner went on once after an error by itself; until a turn ends well. */
	continued?: boolean;
	/** When it was 封存ed (ISO); hidden while no activity came after. */
	archivedAt?: string;
	/** On a worker: archived together with its manager (FOX-283). */
	archivedWithManager?: true;
	/** Marked by the owner (signed session.mark, FOX-283). */
	marked?: true;
	/**
	 * FOX-145: the owner allowed this plain session to record ticket drafts
	 * (signed session.allowTickets); for good, resumes and restarts too.
	 */
	ticketDrafts?: true;
}

/** What `create` was to send first (see SessionManager.#firstMessage). */
interface FirstMessage {
	prompt: string;
	images?: ImageAttachment[];
}

/** A session with no role of its own: the only kind that may be allowed to draft tickets. */
function isPlain(m: Meta): boolean {
	return !(
		m.manager ||
		m.planner ||
		m.deployScript ||
		m.triage ||
		m.report ||
		m.concept ||
		m.parent ||
		m.ticket
	);
}

/**
 * Settings whose hook makes claude ask (can_use_tool) before each edit until
 * the file `allowed` exists. The hook looks each time, so the owner's Allow
 * counts at once in the claude that runs, and claude does not ask again: a
 * request the runner answered would still be a card on the page.
 */
function askToEdit(allowed: string): string {
	const ask = JSON.stringify({
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: "ask",
			permissionDecisionReason: "The owner confirms this session's first edit.",
		},
	});
	const command = `test -e ${shellQuote(allowed)} || echo ${shellQuote(ask)}`;
	return JSON.stringify({
		hooks: {
			PreToolUse: [
				{
					matcher: EDIT_TOOLS.join("|"),
					hooks: [{ type: "command", command }],
				},
			],
		},
	});
}

/** What the session is for, where the runner chooses its model and effort (FOX-356). */
function useOf(m: Meta): SessionUse | undefined {
	if (m.manager) return "dispatch";
	if (m.planner) return m.planner.weekly ? undefined : "planning";
	if (m.concept) return "ideas";
	if (!m.ticket || m.parent) return undefined;
	return m.kind === "art" ? "art" : "ticket";
}

/** Runs in the sandbox (FOX-316): nobody watches it. The others work with the owner there. */
function isSandboxed(m: Meta): boolean {
	return m.ticket !== undefined || m.planner?.weekly === true;
}

/** Project dir of a session that runs in a scratch dir (manager, planner, deploy script, triage). */
function projectDir(m: Meta): string | undefined {
	return (m.manager ?? m.planner ?? m.deployScript ?? m.triage)?.repoDir;
}

/** The repo a manager or planner is about (an old planner's listed path). */
function repoOf(m: Meta): string | undefined {
	return m.planner?.repo ?? projectDir(m);
}

/** What a worker is doing, from its manager's point of view. */
export type WorkerState = "busy" | "idle" | "waiting" | "exited";

interface Live {
	id: string;
	cwd: string;
	child: ChildProcess;
	tail: Tail;
	/** Settles after exit and the last output line was delivered. */
	exited: Promise<void>;
	/** Killed for a new sandbox (#sealAgain). */
	sealing?: boolean;
	/** This runner ends it: its exit mid-turn is no error. */
	ending?: boolean;
	/** An Allow on an edit counts for the whole session (FOX-254). */
	asksToEdit: boolean;
	/** can_use_tool requests claude is blocked on, by request_id. */
	pending: Map<string, PendingReq>;
	/**
	 * A turn is in flight: a user message was sent, or claude started a
	 * turn by itself (each turn opens with system/init, e.g. one that
	 * delivers a finished background task), and its result has not come
	 * back yet.
	 */
	busy: boolean;
	/**
	 * uuids of messages sent that claude has not begun on: one sent mid-turn
	 * is queued, and between that turn's result and its own start the session
	 * looks idle (FOX-195).
	 */
	unread: Set<string>;
	/**
	 * A user line to write when the current turn's result comes, keeping the
	 * session busy across both turns (FOX-100: the setup note after a first
	 * / command, which claude expands only when it stands alone).
	 */
	afterTurn?: string;
	/** What claude is doing, and the background tasks (subagents, background Bash) it still runs (FOX-9). */
	activity: ActivityTracker;
	/** The newest stdout line and when it was read (ms). */
	lastLine?: { seq: number; at: number };
	/** Called on a result, a question, or exit (see waitIdle). */
	waiters: Set<() => void>;
	/** Our control_requests waiting for claude's control_response, by request_id (undefined: none came). */
	controls: Map<
		string,
		(response: Record<string, unknown> | undefined) => void
	>;
	wake(): void;
}

/** Env vars from a parent Claude Code that would make the child think it is nested. */
const STRIP_ENV = [
	"CLAUDECODE",
	"CLAUDE_CODE_ENTRYPOINT",
	"CLAUDE_CODE_SSE_PORT",
	"CLAUDE_CODE_ENABLE_CFC",
	// FOX-115: only a ticket's own session gets it (TICKET_COMPACT_ENV), not
	// one started from a ticket session's tests or a runner that has it set.
	"CLAUDE_CODE_AUTO_COMPACT_WINDOW",
];

/**
 * The runner's env for a claude child: no nesting markers, no FOX_*,
 * and no telemetry (FOX-83: the modern-web-guidance plugin's queries may
 * carry project content).
 */
export function childEnv(claude?: ClaudeCommand): NodeJS.ProcessEnv {
	claude?.guard?.();
	const env: NodeJS.ProcessEnv = { ...process.env, DISABLE_TELEMETRY: "1" };
	for (const k of STRIP_ENV) delete env[k];
	for (const k of Object.keys(env)) if (k.startsWith("FOX_")) delete env[k];
	return { ...env, ...claude?.env };
}

/**
 * Every session runs its tools in the foreground (owner's call): nobody
 * watches a session, and a task left in the background wakes nothing once
 * the turn (or a subagent) ends; a subagent that backgrounded its test run
 * and returned "I'll wait" left FOX-72's session waiting for good. Without
 * background tasks Bash and Agent have no `run_in_background` at all; Bash
 * may wait 30 min (default and max), past a ticket's `ticket test` cap
 * (`TICKET_TEST_TIMEOUT_MS`, 28 min, FOX-124), so any test run
 * fits one call. Monitor is denied in `PERMISSION_ARGS`.
 */
export const FOREGROUND_ENV = {
	CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
	BASH_DEFAULT_TIMEOUT_MS: "1800000",
	BASH_MAX_TIMEOUT_MS: "1800000",
};

/**
 * FOX-115 (FOX-114 D5): a ticket session compacts against a 200k window
 * instead of the model's 1M, so its context stays near 200k tokens and
 * cache reads stop growing with it. The skeleton tells it what to re-read
 * after a compaction. See .claude/refs/claude-cli.md (Auto-compact settings).
 */
export const TICKET_COMPACT_ENV = {
	CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000",
};

/**
 * Sessions run in bypass mode: only paired, signed devices can start or
 * drive them. Deny rules still apply under bypass; pushing stays a human
 * step. A speed bump, not a wall (`bash -c "git push"` gets past it).
 * Monitor is denied too: it runs its command as a background task (see
 * FOREGROUND_ENV).
 *
 * `--permission-prompt-tool stdio`: tools that need the user (AskUserQuestion,
 * and the few checks bypass still asks about, e.g. heredoc scripts) arrive as
 * a can_use_tool control_request on stdout, and claude waits for a
 * control_response on stdin. Without it, AskUserQuestion does not exist
 * under -p. Sessions nobody watches answer their own (autoAnswer).
 */
export const PERMISSION_ARGS = [
	"--permission-prompt-tool",
	"stdio",
	"--permission-mode",
	"bypassPermissions",
	"--disallowedTools",
	"Bash(git push)",
	"Bash(git push *)",
	"Monitor",
];

/** Follows PERMISSION_ARGS: the first entry ends its denied tools. `user` settings load the
 * owner's global instructions; the rest shuts out the MCP, hooks and skills they bring. */
const REPORT_ARGS = [
	"mcp__*",
	"--tools",
	"WebSearch,WebFetch,AskUserQuestion",
	"--strict-mcp-config",
	"--setting-sources",
	"user",
	"--disable-slash-commands",
	"--settings",
	JSON.stringify({ disableAllHooks: true, permissions: { deny: ["Read"] } }),
];

/** claude puts a file named as `@path` in a message into the chat, whatever `--tools` says. */
const REPORT_ENV = { CLAUDE_CODE_DISABLE_ATTACHMENTS: "1" };

/** A stdin user line; `uuid` names it in claude's command_lifecycle lines and replay. */
export function userMessage(
	text: string,
	uuid?: string,
	images: ImageAttachment[] = [],
): string {
	// [text, ...image]; no empty text block (the API refuses one).
	const content = [
		...(text.trim() || !images.length ? [{ type: "text", text }] : []),
		...images.map((i) => ({
			type: "image",
			source: { type: "base64", media_type: i.mediaType, data: i.data },
		})),
	];
	return `${JSON.stringify({ type: "user", ...(uuid && { uuid }), message: { role: "user", content } })}\n`;
}

const LEFTOVER_LOOK_MS = 500;

/** How long a control_request (interrupt, withdraw) waits for claude's answer. */
const CONTROL_TIMEOUT_MS = 5000;

/**
 * Runs `claude -p` in stream-json mode, one process per session. stdout goes
 * to a file (not a pipe) in the session dir, in its own process group, so a
 * turn in flight finishes even if the runner dies. The runner tails the file.
 */
export class SessionManager {
	readonly #dir: string;
	readonly #worktrees: string;
	readonly #managers: string;
	readonly #planners: string;
	readonly #stateDir: string;
	readonly #claudeFor: (agent: string | undefined) => ClaudeCommand;
	readonly #on: SessionEvents;
	readonly #squashesOf: SessionLimits["squashes"];
	/** FOX-177: the agent of each session a claude was spawned for (see agentOf). */
	readonly #agents = new Map<string, string | undefined>();
	/** FOX-173: sessions closeIdle is closing, until their claude exited. */
	readonly #closingIdle = new Map<string, Promise<void>>();
	readonly #live = new Map<string, Live>();
	readonly #maxLine: number;
	readonly #historyBytes: number;
	readonly #starting = new Map<string, Promise<Live>>();
	/** Sessions whose worktree setup script runs; claude starts after it. */
	readonly #settingUp = new Map<string, Promise<void>>();
	/** Creates and sends in progress: closeAll closes what they start. */
	readonly #opening = new Set<Promise<unknown>>();
	#closing = false;
	readonly #log?: (msg: string) => void;
	readonly #controlTimeoutMs: number;
	readonly #sandbox: Sandbox;

	constructor(
		stateDir: string,
		/** FOX-177: one command, or the command of a session's agent (Meta.agent). */
		claude: ClaudeCommand | ((agent: string | undefined) => ClaudeCommand),
		on: SessionEvents,
		limits: SessionLimits,
	) {
		this.#dir = join(stateDir, "sessions");
		this.#worktrees = join(stateDir, "worktrees");
		this.#managers = join(stateDir, "managers");
		this.#planners = join(stateDir, "planners");
		this.#stateDir = stateDir;
		this.#claudeFor = typeof claude === "function" ? claude : () => claude;
		this.#on = on;
		this.#maxLine = limits.maxLineBytes ?? 200_000;
		this.#historyBytes = limits.historyBytes ?? 400_000;
		this.#log = limits.log;
		this.#squashesOf = limits.squashes;
		this.#controlTimeoutMs = limits.controlTimeoutMs ?? CONTROL_TIMEOUT_MS;
		this.#sandbox = limits.sandbox;
	}

	/**
	 * The squash commits recorded for the repo of `wt`. The hub not answering
	 * leaves none, so a worktree squashed in is kept, never one lost.
	 */
	async #squashes(wt: Worktree): Promise<Squash[]> {
		if (wt.removed || !this.#squashesOf) return [];
		return this.#squashesOf(wt.repo).catch((e: Error) => {
			this.#log?.(`squash commits of ${wt.repo}: ${e.message}`);
			return [];
		});
	}

	/**
	 * Starts a session. With `worktree`, claude runs in a new git worktree of
	 * `cwd`'s repo (under the state dir, on branch `fox/<id8>`), in the same
	 * subdirectory `cwd` was in.
	 */
	async create(
		cwd: string,
		prompt: string,
		opts: {
			/** What it is called; absent = the start of `prompt`. */
			title?: string;
			/** `start`: the commit the branch starts at (default: base's tip). */
			worktree?: { base?: string; start?: string };
			/** Start a manager for the project at `cwd` (see manager.ts). */
			manager?: boolean;
			/** Start a planner for the project at `cwd` (see plannerPrompt). */
			planner?: boolean;
			/** That planner is the weekly check's (FOX-261). */
			weekly?: boolean;
			/** The concept that planner was started from (FOX-215). */
			planConcept?: ConceptAt;
			/** Write the deploy script of this listed repo, cloned at `cwd` (see deployScriptRules). */
			deployScript?: string;
			/** Triage the followups of this listed repo, cloned at `cwd` (see triageRules). */
			triage?: string;
			/** Answer about a report (see reportRules): `cwd` is not used. */
			report?: boolean;
			/** Discuss a concept (see conceptRules): `cwd` is not used. */
			concept?: ConceptRef;
			/** The manager creating this worker. */
			parent?: string;
			ticket?: number;
			/** See Meta.weight. */
			weight?: Weight;
			/** See Meta.kind. */
			kind?: TicketKind;
			/** See Meta.repo. */
			repo?: string;
			/** See Meta.authorization (ticket sessions only). */
			authorization?: string;
			/** See Meta.startText. */
			startText?: string;
			/** The hash of the ticket's spec in `prompt` (see Meta.spec). */
			spec?: string;
			/** See Meta.agent (a worker takes its parent's). */
			agent?: string;
			/** Images of the first message, after `prompt` (FOX-95; checked by the caller). */
			images?: ImageAttachment[];
		} = {},
	): Promise<string> {
		return this.#opens(() => this.#create(cwd, prompt, opts));
	}

	async #create(
		cwd: string,
		prompt: string,
		opts: NonNullable<Parameters<SessionManager["create"]>[2]>,
	): Promise<string> {
		if (!opts.concept && !opts.report) {
			const st = await stat(cwd).catch(() => undefined);
			if (!st?.isDirectory()) throw new Error(`not a directory: ${cwd}`);
		}
		if (opts.manager && opts.worktree)
			throw new Error("a manager does not run in a worktree");
		if (
			opts.planner &&
			(opts.manager || opts.worktree || opts.parent || opts.ticket)
		)
			throw new Error(
				"a planner runs alone: not as a manager, worker, in a worktree or on a ticket",
			);
		if (
			opts.deployScript &&
			(opts.manager ||
				opts.planner ||
				opts.worktree ||
				opts.parent ||
				opts.ticket)
		)
			throw new Error("a deploy script session has no other role");
		if (
			opts.triage &&
			(opts.manager ||
				opts.planner ||
				opts.deployScript ||
				opts.worktree ||
				opts.parent ||
				opts.ticket)
		)
			throw new Error("a triage session has no other role");
		if (
			opts.concept &&
			(opts.manager ||
				opts.planner ||
				opts.deployScript ||
				opts.triage ||
				opts.worktree ||
				opts.parent ||
				opts.ticket)
		)
			throw new Error("a concept discussion has no other role");
		if (opts.report) {
			if (
				opts.manager ||
				opts.planner ||
				opts.deployScript ||
				opts.triage ||
				opts.concept ||
				opts.worktree ||
				opts.parent ||
				opts.ticket
			)
				throw new Error("a report chat has no other role");
			if (this.#claudeFor(opts.agent).kind === "grok")
				throw new Error(
					"A Grok agent cannot answer about a report: its CLI cannot limit a chat to web lookup only. Use a Claude agent.",
				);
		}

		const id = crypto.randomUUID();
		// These run in a scratch dir of their own; all but a concept
		// discussion and a report chat read a project from there.
		const manager = opts.manager && { repoDir: cwd };
		const planner = opts.planner && {
			repoDir: cwd,
			concept: opts.planConcept?.id,
			conceptRev: opts.planConcept?.rev,
			...(opts.weekly && { weekly: true as const }),
		};
		const deployScript = opts.deployScript
			? { repo: opts.deployScript, repoDir: cwd }
			: undefined;
		const triage = opts.triage
			? { repo: opts.triage, repoDir: cwd }
			: undefined;
		if (
			manager ||
			planner ||
			deployScript ||
			triage ||
			opts.concept ||
			opts.report
		) {
			const scratch = manager ? this.#managers : this.#planners;
			cwd = join(scratch, id);
			await ensurePrivateDir(scratch);
			await ensurePrivateDir(cwd);
		}
		let worktree: Worktree | undefined;
		if (opts.worktree) {
			await ensurePrivateDir(this.#worktrees);
			const r = await addWorktree(
				cwd,
				id,
				join(this.#worktrees, id),
				opts.worktree.base,
				opts.worktree.start,
			);
			worktree = r.wt;
			cwd = r.cwd;
		}
		await ensurePrivateDir(join(this.#dir, id));
		const agent = opts.parent
			? (await this.#meta(opts.parent))?.agent
			: opts.agent;
		const meta: Meta = {
			id,
			cwd,
			createdAt: new Date().toISOString(),
			title: deployScript
				? `Deploy script: ${deployScript.repo}`
				: triage
					? `Follow-ups: ${triage.repo}`
					: (opts.title ?? titleOf(prompt)),
			// Nothing tailed yet; a meta without it is from before FOX-8.
			doneSize: 0,
			...(worktree && { worktree }),
			...(manager && { manager }),
			...(planner && { planner }),
			...(deployScript && { deployScript }),
			...(triage && { triage }),
			...(opts.concept && { concept: opts.concept }),
			...(opts.report && { report: true as const }),
			...(opts.parent && { parent: opts.parent }),
			...(agent && { agent }),
			...(opts.ticket && { ticket: opts.ticket }),
			...(opts.ticket &&
				!opts.parent &&
				opts.weight && { weight: opts.weight }),
			...(opts.ticket &&
				!opts.parent &&
				opts.kind &&
				opts.kind !== "feature" && { kind: opts.kind }),
			...(opts.ticket && !opts.parent && opts.repo && { repo: opts.repo }),
			...(opts.ticket &&
				!opts.parent &&
				opts.authorization && { authorization: opts.authorization }),
			...(opts.startText && { startText: opts.startText }),
			...(opts.spec && { spec: { hash: opts.spec, at: 0 } }),
		};
		if (meta.kind === "art") await this.saveReferences(id, opts.images ?? []);
		if (worktree && (await hasSetup(worktree))) {
			// Setup (npm ci …) can take minutes; the command's ack cannot wait.
			const first: FirstMessage = { prompt, images: opts.images };
			if (meta.authorization)
				await writePrivate(this.#firstMessage(id), JSON.stringify(first));
			await this.#updateMeta(id, () => ({ ...meta, setupPending: true }));
			this.#beginSetup(meta, worktree, first);
			return id;
		}
		let live: Live;
		try {
			live = await this.#spawn(meta, "new", { offset: 0, seq: 0 });
		} catch (e) {
			// Nothing ran in it yet; do not leave an orphan behind.
			if (worktree) await removeWorktree(worktree).catch(() => {});
			throw e;
		}
		live.busy = true;
		live.child.stdin?.write(userMessage(prompt, undefined, opts.images));
		this.#on.state?.(id);
		return id;
	}

	/**
	 * An art ticket's own images, then those of the owner's answers (FOX-218),
	 * as files too (FOX-217): `ticket draw --image`
	 * takes files, and a session has the images of its first message only to
	 * look at. Again on a come-back: the owner may have changed them. Files the
	 * session put there itself stay.
	 */
	async saveReferences(id: string, images: readonly ImageAttachment[]) {
		const dir = join(this.artDir(id), "reference");
		// A link the session put there would lead out of its sandbox.
		if (!(await lstat(dir).catch(() => undefined))?.isDirectory())
			await rm(dir, { force: true });
		if (images.length) await mkdir(dir, { recursive: true, mode: 0o700 });
		if (existsSync(dir))
			for (const f of await readdir(dir))
				if (/^\d+\.\w+$/.test(f)) await rm(join(dir, f));
		for (const [i, { mediaType, data }] of images.entries())
			await writeFile(join(dir, referenceFile(i, mediaType)), data, "base64");
	}

	/** A file ticket session `id` names → the same file for the runner to read. */
	async readable(id: string, path: string): Promise<string> {
		const cwd = (await this.#meta(id))?.worktree?.path;
		return this.#sandbox.readable(path, this.tmpDir(id), [
			this.artDir(id),
			...(cwd ? [cwd] : []),
		]);
	}

	/** A sandboxed session's `/tmp`, kept across its resumes. */
	tmpDir(id: string): string {
		return join(this.#dir, id, "tmp");
	}

	/** A sandboxed session's copy of `.claude.json`, made again at each start. */
	#claudeJson(id: string): string {
		return join(this.#dir, id, "claude.json");
	}

	/** What a closed session's sandbox needs no more. */
	async #dropTmp(id: string) {
		await removeTree(this.tmpDir(id));
		await rm(this.#claudeJson(id), { force: true });
	}

	/** `claude args` in the sandbox of a session nobody watches (FOX-316). */
	async #boxed(
		meta: Meta,
		claude: ClaudeCommand,
		args: string[],
		env: NodeJS.ProcessEnv,
	): Promise<Boxed & { box: Box }> {
		const dir = join(this.#dir, meta.id);
		const tmp = this.tmpDir(meta.id);
		await mkdir(tmp, { recursive: true, mode: 0o700 });
		const box: Box = {
			cwd: meta.cwd,
			tmp,
			tree: meta.worktree?.path,
			// Without a worktree it runs in a scratch dir of its own.
			rw: [
				...(meta.worktree ? [] : [meta.cwd]),
				...(env.FOX_ART_DIR ? [env.FOX_ART_DIR] : []),
			],
			ro: [join(dir, "plugin"), join(dir, "setup.log")],
		};
		if (claude.kind === "grok") box.grokDir = env.GROK_HOME;
		else {
			box.claudeDir = env.CLAUDE_CONFIG_DIR ?? this.#sandbox.claudeDir;
			box.claudeJson = this.#claudeJson(meta.id);
		}
		return { ...(await this.#sandbox.wrap(claude.bin, args, env, box)), box };
	}

	/** A ticket session's first message, kept until its claude has it: a restart during the setup sends it (FOX-389). */
	#firstMessage(id: string): string {
		return join(this.#dir, id, "first-message.json");
	}

	#beginSetup(meta: Meta, wt: Worktree, { prompt, images }: FirstMessage) {
		void this.#whileSettingUp(
			meta.id,
			this.#setupThenStart(meta, wt, prompt, images),
		);
	}

	/** Its session lists as `setup` until `work` is over. */
	#whileSettingUp<T>(id: string, work: Promise<T>): Promise<T> {
		const p = work.finally(() => {
			this.#settingUp.delete(id);
			this.#on.state?.(id);
		});
		this.#settingUp.set(
			id,
			p.then(
				() => {},
				() => {},
			),
		);
		// Setting up is work in progress too (FOX-105: the Runner tab asks first).
		this.#on.state?.(id);
		return p;
	}

	/** Whether the session's worktree setup was interrupted, so its claude never started. */
	async setupCutOff(id: string): Promise<boolean> {
		if (this.#settingUp.has(id)) return false;
		return (await this.#meta(id))?.setupPending === true;
	}

	/** Sets up a ticket session's worktree again after setupCutOff, then starts its claude with the first message it never got. */
	async setUpAgain(id: string) {
		return this.#opens(() => this.#setUpAgain(id));
	}

	async #setUpAgain(id: string) {
		this.#refuseWhileSettingUp(id);
		const meta = await this.#meta(id);
		if (!meta?.setupPending || !meta.worktree)
			throw new Error(`session ${id}: no interrupted worktree setup`);
		const first = await readJson<FirstMessage>(this.#firstMessage(id));
		if (!first) throw new Error(`session ${id}: its first message is gone`);
		this.#beginSetup(meta, meta.worktree, first);
	}

	async #setupThenStart(
		meta: Meta,
		wt: Worktree,
		prompt: string,
		images?: ImageAttachment[],
	) {
		const logPath = join(this.#dir, meta.id, "setup.log");
		let why = "";
		const r = await runSetup(this.#sandbox, wt, logPath).catch((e: Error) => {
			this.#log?.(`setup ${meta.id}: ${e.message}`);
			why = e.message;
			return { ran: true as const, code: null, timedOut: false };
		});
		const ok = r.ran && r.code === 0;
		this.#log?.(
			`setup ${meta.id}: ${ok ? "ok" : r.ran && r.timedOut ? "timed out" : `exit ${r.ran ? r.code : "?"}`}`,
		);
		const note = ok
			? ""
			: `[fox] The worktree setup script (${SETUP_SCRIPT}) ${r.ran && r.timedOut ? "timed out" : `failed (${why || `exit ${r.ran ? r.code : "?"}`})`}. Log: ${logPath}. Fix the environment first if the task needs it.`;
		const open = async () => {
			const live = await this.#spawn(meta, "new", { offset: 0, seq: 0 });
			live.busy = true;
			if (note && isSlashCommand(prompt)) {
				// claude expands a / command only when `/` is the first character
				// of a one-text message: the command goes alone, the note after it.
				live.afterTurn = userMessage(note);
				live.child.stdin?.write(userMessage(outgoingText(prompt)));
			} else
				live.child.stdin?.write(
					userMessage(
						note ? `${note}\n\n${prompt}` : prompt,
						undefined,
						images,
					),
				);
			await rm(this.#firstMessage(meta.id), { force: true });
		};
		try {
			await open();
		} catch (e) {
			const reason = (e as Error).message;
			this.#log?.(`start ${meta.id} after setup: ${reason}`);
			this.#on.notOpened?.(meta.id, reason, async () =>
				// Set up again meanwhile (setUpAgain): that one starts its claude.
				this.#settingUp.has(meta.id)
					? false
					: this.#whileSettingUp(meta.id, this.#openAgain(meta.id, open)),
			);
		}
	}

	/** Claude after the setup once more, without the setup. False: it started meanwhile, or the worktree is gone. */
	async #openAgain(id: string, open: () => Promise<void>): Promise<boolean> {
		const now = await this.#meta(id);
		if (!now?.setupPending || now.worktree?.removed) return false;
		await open();
		return true;
	}

	#refuseWhileSettingUp(id: string) {
		if (this.#settingUp.has(id))
			throw new Error(
				`session ${id} is still running ${SETUP_SCRIPT}; try again when claude starts`,
			);
	}

	/**
	 * Ends the session's claude and removes its worktree when that loses
	 * nothing (clean and in base: merged or squashed in by 驗收; see removeWorktree). Refused while
	 * a turn runs or a question waits. The transcript stays; a session without
	 * a worktree can still be resumed afterwards.
	 */
	async close(id: string): Promise<SessionClosed> {
		const meta = isSessionId(id) ? await this.#meta(id) : undefined;
		if (!meta) throw new Error(`no such session: ${id}`);
		this.#refuseWhileSettingUp(id);
		if (this.#starting.has(id))
			throw new Error(`session ${id} is starting; try again`);
		const s = this.#live.get(id);
		if (s) {
			if (s.busy || s.pending.size)
				throw new Error(`session ${id} is mid-turn; wait for it to finish`);
			s.child.stdin?.end();
			await s.exited;
		} else if (meta.pid && claudeAlive(meta.pid, id))
			throw new Error(
				`session ${id}: claude (pid ${meta.pid}) is still running a turn`,
			);
		await this.#dropTmp(id);
		await this.clearStopped(id);
		if (!meta.worktree) return { sessionId: id };
		const r = await removeWorktree(
			meta.worktree,
			await this.#squashes(meta.worktree),
		);
		if (r.removed && !meta.worktree.removed) {
			await this.#patchMeta(id, {
				worktree: { ...meta.worktree, removed: true },
			});
			this.#on.state?.(id);
		}
		this.#log?.(
			`close ${id}: worktree ${r.removed ? "removed" : `kept (${r.reason})`}`,
		);
		return { sessionId: id, worktree: r };
	}

	/**
	 * FOX-145: lets plain session `id` record ticket drafts. Only while it is
	 * idle: its claude (if any) is ended, the grant goes into meta, and
	 * `text` is sent, which resumes it with a token and the drafting rules.
	 */
	async allowTickets(id: string, text: string): Promise<void> {
		const meta = isSessionId(id) ? await this.#meta(id) : undefined;
		if (!meta) throw new Error(`no such session: ${id}`);
		if (!isPlain(meta))
			throw new Error(
				"only a plain session can be allowed to draft tickets, not a planner, manager, worker, ticket, concept, report or deploy script session",
			);
		if (meta.ticketDrafts)
			throw new Error(`session ${id} may draft tickets already`);
		this.#refuseWhileSettingUp(id);
		if (this.#starting.has(id))
			throw new Error(`session ${id} is starting; try again`);
		const s = this.#live.get(id);
		if (s?.busy || s?.pending.size)
			throw new Error(`session ${id} is mid-turn; wait for it to finish`);
		if (!s && meta.pid && claudeAlive(meta.pid, id))
			throw new Error(
				`session ${id}: claude (pid ${meta.pid}) is still running a turn`,
			);
		await this.#patchMeta(id, { ticketDrafts: true });
		this.#log?.(`allow tickets ${id}`);
		// A new process: only a spawn hands out the token and the rules.
		if (s) {
			s.child.stdin?.end();
			await s.exited;
		}
		await this.send(id, text);
	}

	/**
	 * Ends the session's claude even mid-turn and removes its worktree and
	 * branch whatever is in them (FOX-65: the ticket is another runner's now).
	 * The transcript stays (its cost still counts).
	 */
	async discard(id: string): Promise<void> {
		const meta = isSessionId(id) ? await this.#meta(id) : undefined;
		if (!meta) throw new Error(`no such session: ${id}`);
		await this.#settingUp.get(id);
		// claude leads its own process group (detached): its tools (tests,
		// servers) go with it, before their worktree is removed.
		const s = this.#live.get(id);
		const pid = s?.child.pid ?? meta.pid;
		if (s || (pid && claudeAlive(pid, id))) {
			if (s) s.ending = true;
			s?.child.stdin?.end();
			const group = (sig: NodeJS.Signals | 0) => {
				try {
					return !!pid && process.kill(-pid, sig);
				} catch {
					return false;
				}
			};
			group("SIGTERM");
			let exited = false;
			void s?.exited.then(() => {
				exited = true;
			});
			// The group too: a sandbox's outer process ends before its claude (FOX-316).
			const alive = () => (s && !exited) || group(0);
			// SIGKILL after 5s; give up waiting after 10s.
			for (let ms = 0; alive() && ms < 10_000; ms += 200) {
				if (ms === 5000) group("SIGKILL");
				await new Promise((r) => setTimeout(r, 200));
			}
		}
		await this.#dropTmp(id);
		await this.clearStopped(id);
		if (!meta.worktree || meta.worktree.removed) return;
		await discardWorktree(meta.worktree);
		await this.#patchMeta(id, {
			worktree: { ...meta.worktree, removed: true },
		});
		this.#on.state?.(id);
		this.#log?.(`discard ${id}: worktree and branch removed`);
	}

	/**
	 * 封存 marks (see SessionArchive); the caller closed the session first.
	 * `withManager`: a worker archived because its manager was.
	 */
	setArchived(
		id: string,
		at: string | undefined,
		withManager = false,
	): Promise<void> {
		// undefined drops the key: meta.json is JSON.
		return this.#patchMeta(id, {
			archivedAt: at,
			archivedWithManager: (at && withManager) || undefined,
		});
	}

	/**
	 * Whether an archived worker was archived on its own. Those archived with
	 * their manager before FOX-283 have only its archivedAt to tell.
	 */
	async #archivedAlone(meta: Meta): Promise<boolean> {
		if (!meta.parent || meta.archivedWithManager) return false;
		return (await this.archivedAtOf(meta.parent)) !== meta.archivedAt;
	}

	/** Marks or unmarks a top-level session (see SessionMark). */
	async setMarked(id: string, marked: boolean): Promise<void> {
		const meta = await this.#meta(id);
		if (!meta) throw new Error(`no such session: ${id}`);
		if (meta.parent)
			throw new Error("a worker cannot be marked; mark its manager");
		await this.#patchMeta(id, { marked: marked || undefined });
	}

	async archivedAtOf(id: string): Promise<string | undefined> {
		return isSessionId(id) ? (await this.#meta(id))?.archivedAt : undefined;
	}

	/**
	 * Whether a claude is or may soon be attached to `id`: one live, one
	 * starting or setting up, or one left alive from before a restart.
	 */
	async hasClaude(id: string): Promise<boolean> {
		if (this.#live.has(id) || this.#settingUp.has(id) || this.#starting.has(id))
			return true;
		const pid = isSessionId(id) ? (await this.#meta(id))?.pid : undefined;
		return Boolean(pid && claudeAlive(pid, id));
	}

	/** A claude left alive from before a restart: no runner reads it. */
	#leftover(meta: Meta): boolean {
		const { id, pid } = meta;
		if (this.#live.has(id) || this.#settingUp.has(id)) return false;
		return Boolean(pid && claudeAlive(pid, id));
	}

	async isLeftover(id: string): Promise<boolean> {
		const meta = await this.#meta(id);
		return meta !== undefined && this.#leftover(meta);
	}

	/** The sessions with a claude from before a restart → whether it is in a turn. */
	async leftovers(): Promise<Map<string, boolean>> {
		const out = new Map<string, boolean>();
		const ids = await readdir(this.#dir).catch(() => [] as string[]);
		for (const id of ids.filter(isSessionId))
			if (await this.isLeftover(id)) out.set(id, await this.#endsMidTurn(id));
		return out;
	}

	/** Atomic: a list() reading meta.json meanwhile never sees half of it. */
	async #writeMeta(meta: Meta) {
		await writePrivate(
			join(this.#dir, meta.id, "meta.json"),
			JSON.stringify(meta),
		);
	}

	/**
	 * Sends a user message. A session with no claude attached (ended, or the
	 * runner restarted) is resumed first: `claude --resume` keeps the id and
	 * its transcript, and output appends to the same out.jsonl, so seq goes on
	 * where it stopped. `once`: it uses up the session's one time to go on
	 * after an error (mayContinue), unless the runner is stopping.
	 */
	async send(
		id: string,
		text: string,
		uuid?: string,
		images?: ImageAttachment[],
		opts: { once?: boolean } = {},
	) {
		return this.#opens(async () => {
			if (opts.once) await this.markContinued(id);
			await this.#send(id, text, uuid, images);
		});
	}

	async #send(
		id: string,
		text: string,
		uuid?: string,
		images?: ImageAttachment[],
	) {
		this.#refuseWhileSettingUp(id);
		// FOX-173: its claude is being closed by closeIdle: resume once it exited.
		// Awaited only when there is one: no gap for a close to start in.
		const closing = this.#closingIdle.get(id);
		if (closing) await closing;
		const s = this.#live.get(id) ?? (await this.#resume(id));
		if (!s.child.stdin?.writable) throw new Error(`session not running: ${id}`);
		// claude does not read user messages while it waits; this one would
		// sit unseen and land after the answer.
		if (s.pending.size)
			throw new Error(`session ${id} is waiting for an answer first`);
		s.busy = true;
		if (uuid) s.unread.add(uuid);
		this.#turnBegan(id);
		s.child.stdin.write(userMessage(text, uuid, images));
		this.#on.state?.(id);
	}

	/**
	 * FOX-173: ends the session's claude (stdin closed, no signal) when it is
	 * attached, between turns, asks nothing and has begun on every message sent
	 * to it; the session, worktree and transcript stay, and the next send
	 * resumes it. False: left running.
	 */
	async closeIdle(id: string): Promise<boolean> {
		const s = this.#live.get(id);
		if (!s || s.busy || s.pending.size || s.unread.size) return false;
		if (!s.child.stdin?.writable) return false;
		this.#log?.(`close idle claude of ${id}`);
		s.child.stdin.end();
		this.#closingIdle.set(id, s.exited);
		try {
			await s.exited;
		} finally {
			this.#closingIdle.delete(id);
		}
		return true;
	}

	/**
	 * Stop the turn in flight: claude ends it with an error_during_execution
	 * result and keeps running. Also while it waits on a question (claude
	 * cancels the question itself). Throws before writing anything when no
	 * turn runs; false: written, but claude did not answer in time.
	 */
	async interrupt(id: string) {
		const s = this.#attached(id);
		if (!s.busy && !s.pending.size)
			throw new Error(`session ${id} is not in a turn`);
		this.#log?.(`interrupt ${id}`);
		// The owner stopped it: no turn of ours starts after this one.
		s.afterTurn = undefined;
		return (
			(await this.#control(s, { subtype: "interrupt" }))?.subtype === "success"
		);
	}

	/**
	 * Take back a message sent with `uuid` that claude has not read yet.
	 * false: it read it already. No answer in time throws: claude may still
	 * take it back, so the page must not drop it as read.
	 * claude decides even between turns: a queued message may be about to run.
	 */
	async withdraw(id: string, uuid: string): Promise<boolean> {
		const s = this.#attached(id);
		const r = await this.#control(s, {
			subtype: "cancel_async_message",
			message_uuid: uuid,
		});
		if (!r)
			throw new Error("claude did not answer the withdraw; try again later");
		const response = r.response as { cancelled?: unknown } | undefined;
		return r.subtype === "success" && response?.cancelled === true;
	}

	/**
	 * FOX-316: the read-only mount of `path` is gone from this session's sandbox
	 * (watchSettings). A mount cannot be put back from outside, so its claude is
	 * killed; one in a turn goes on at once in a new sandbox, any other at its
	 * next message. The weekly check is over: its exit is reported.
	 */
	#sealAgain(s: Live, path: string) {
		if (s.sealing) return;
		s.sealing = true;
		s.ending = true;
		this.#log?.(`session ${s.id}: ${path} was replaced; new sandbox`);
		const { busy } = s;
		try {
			if (s.child.pid) process.kill(-s.child.pid, "SIGKILL");
		} catch {}
		if (!busy || !s.child.stdin?.writable) return;
		void (async () => {
			await s.exited;
			if (!(await this.isWeekly(s.id))) await this.send(s.id, SEALED_TEXT);
		})().catch((e: Error) => {
			this.#log?.(`session ${s.id}: go on in a new sandbox: ${e.message}`);
			this.#on.notSent?.(s.id, SEALED_TEXT, e.message);
		});
	}

	/** The session's claude, which takes stdin; else an error. */
	#attached(id: string): Live {
		const s = this.#live.get(id);
		if (!s?.child.stdin?.writable)
			throw new Error(`session not running: ${id}`);
		return s;
	}

	/** Write a control_request and wait for its control_response (undefined: none came). */
	#control(
		s: Live,
		request: Record<string, unknown>,
	): Promise<Record<string, unknown> | undefined> {
		const requestId = crypto.randomUUID();
		return new Promise((resolve) => {
			const done = (r: Record<string, unknown> | undefined) => {
				clearTimeout(timer);
				s.controls.delete(requestId);
				resolve(r);
			};
			const timer = setTimeout(() => done(undefined), this.#controlTimeoutMs);
			s.controls.set(requestId, done);
			s.child.stdin?.write(
				`${JSON.stringify({ type: "control_request", request_id: requestId, request })}\n`,
			);
		});
	}

	/** Reply to a can_use_tool request: allow (with AskUserQuestion answers) or deny. */
	async answer(a: SessionAnswer) {
		const s = this.#attached(a.sessionId);
		const req = s.pending.get(a.requestId);
		if (!req)
			throw new Error(`no pending question ${a.requestId} in ${a.sessionId}`);
		s.pending.delete(a.requestId);
		// Before claude hears of it: its next edit looks for the file.
		if (
			s.asksToEdit &&
			a.decision === "allow" &&
			EDIT_TOOLS.includes(req.toolName)
		)
			await writePrivate(this.#editsAllowed(a.sessionId), "");
		this.#on.state?.(a.sessionId);
		const response =
			a.decision === "allow"
				? {
						behavior: "allow",
						updatedInput: a.answers
							? { ...req.input, answers: a.answers }
							: req.input,
					}
				: { behavior: "deny", message: a.message ?? "The user declined." };
		s.child.stdin?.write(
			`${JSON.stringify({
				type: "control_response",
				response: { subtype: "success", request_id: a.requestId, response },
			})}\n`,
		);
	}

	/** Exists once the owner allowed an edit in plain session `id` (FOX-254): for good, resumes and restarts too. */
	#editsAllowed(id: string): string {
		return join(this.#dir, id, "edits-allowed");
	}

	#resume(id: string): Promise<Live> {
		// Two sends racing must not start two claudes on one transcript.
		let p = this.#starting.get(id);
		if (!p) {
			p = this.#doResume(id).finally(() => this.#starting.delete(id));
			this.#starting.set(id, p);
		}
		return p;
	}

	async #doResume(id: string): Promise<Live> {
		const meta = isSessionId(id) ? await this.#meta(id) : undefined;
		if (!meta) throw new Error(`no such session: ${id}`);
		if (meta.worktree?.removed)
			throw new Error(
				`session ${id}: its worktree was removed; start a new session`,
			);
		if (meta.setupPending)
			throw new Error(
				`session ${id}: its worktree setup was interrupted before claude started; ${
					existsSync(this.#firstMessage(id))
						? "after a restart the runner sets it up again by itself, once auto-start is on and the quota allows it; do not close it"
						: "close it and start a new session"
				}`,
			);
		const already = this.#live.get(id);
		if (already) return already;
		// A runner that died left its claude to finish the turn on its own.
		if (meta.pid && claudeAlive(meta.pid, id))
			throw new Error(
				`session ${id}: the previous claude (pid ${meta.pid}) is still running; try again when its turn ends`,
			);
		// A turn its claude finished alone, before the resume tails past it.
		await this.#untailedDone(id, meta);
		const outPath = join(this.#dir, id, "out.jsonl");
		const at = await endOf(outPath);
		this.#log?.(`resume ${id} at seq ${at.seq}`);
		return this.#spawn(meta, "resume", at);
	}

	async #spawn(
		meta: Meta,
		mode: "new" | "resume",
		at: { offset: number; seq: number },
	): Promise<Live> {
		const { id, cwd } = meta;
		const dir = join(this.#dir, id);
		const outPath = join(dir, "out.jsonl");
		const out = await open(outPath, "a", 0o600);
		const err = await open(join(dir, "err.log"), "a", 0o600);

		this.#on.spawned?.(
			id,
			mode === "resume" ? (await this.#usage(id)).last : 0,
		);
		this.#agents.set(id, meta.agent);
		const claude = this.#claudeFor(meta.agent);
		const env = {
			...childEnv(claude),
			...FOREGROUND_ENV,
			...(meta.report && REPORT_ENV),
		};
		const extra: string[] = [];
		const mgr = meta.manager;
		if (
			mgr ||
			meta.planner ||
			meta.deployScript ||
			meta.triage ||
			meta.concept ||
			meta.ticket ||
			meta.ticketDrafts
		) {
			// A new token per process: the hash in meta.json names the live one.
			// Scopes a session to its workers / ticket; not a wall against same-uid code.
			const t = newToken();
			meta = { ...meta, tokenHash: t.hash };
			Object.assign(env, {
				FOX_SESSION_ID: id,
				FOX_SESSION_TOKEN: t.token,
				FOX_RUNNER_STATE: isSandboxed(meta)
					? this.#sandbox.socketDir
					: this.#stateDir,
				FOX_RUNNER_BIN: RUNNER_BIN,
				...(meta.ticket && { FOX_TICKET: String(meta.ticket) }),
			});
		}
		let rules: string | undefined;
		if (mgr) {
			extra.push("--add-dir", mgr.repoDir);
			rules = managerPrompt(mgr.repoDir, meta.ticket);
		} else if (meta.planner) {
			extra.push("--add-dir", meta.planner.repoDir);
			rules = meta.planner.weekly
				? weeklyRules(meta.planner.repoDir)
				: plannerPrompt(meta.planner.repoDir, {
						repo: meta.planner.repo,
						fromConcept: meta.planner.concept !== undefined,
					});
		} else if (meta.deployScript) {
			const { repo, repoDir } = meta.deployScript;
			extra.push("--add-dir", repoDir);
			rules = deployScriptRules(repo, repoDir);
		} else if (meta.triage) {
			const { repo, repoDir } = meta.triage;
			extra.push("--add-dir", repoDir);
			rules = triageRules(repo, repoDir);
		} else if (meta.concept) rules = conceptRules();
		else if (meta.report) rules = reportRules();
		else if (meta.ticketDrafts)
			rules = drafterPrompt(meta.worktree?.repo ?? cwd);
		else if (meta.ticket && meta.parent)
			rules = workerTicketPrompt(meta.ticket);
		else if (meta.ticket) {
			// FOX-116: a short skeleton; the phase documents are a plugin of
			// its own, filled in for this ticket on every start.
			const plugin = join(dir, "plugin");
			rules = await writeTicketPlugin(plugin, meta.ticket, {
				weight: meta.weight,
				base: meta.worktree?.base,
				kind: meta.kind,
				repo: meta.repo,
				agent: claude.kind,
			});
			extra.push("--plugin-dir", plugin);
			Object.assign(env, TICKET_COMPACT_ENV);
			if (meta.kind === "art") {
				// FOX-176: the candidates' originals, until the owner picked;
				// outside the worktree, so none can be committed by mistake.
				const art = this.artDir(meta.id);
				await mkdir(art, { recursive: true, mode: 0o700 });
				Object.assign(env, { FOX_ART_DIR: art });
			}
		}
		// FOX-254: plain, and in the owner's own checkout.
		const asks = claude.kind !== "grok" && isPlain(meta) && !meta.worktree;
		let plain: string | undefined;
		if (asks) {
			const allowed = this.#editsAllowed(id);
			extra.push("--settings", askToEdit(allowed));
			plain = plainRules(existsSync(allowed));
		}
		// Every session, new or resumed (FOX-50, FOX-327).
		if (!meta.report) extra.push("--plugin-dir", ART_PLUGIN);
		extra.push(
			"--append-system-prompt",
			[LANGUAGE_RULE, plain, rules].filter(Boolean).join("\n\n"),
		);
		const args = [
			...(claude.prefixArgs ?? []),
			"-p",
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"--verbose",
			"--replay-user-messages",
			...PERMISSION_ARGS,
			...(projectDir(meta) || meta.concept ? EDIT_TOOLS : []),
			...(meta.report ? REPORT_ARGS : []),
			...modelArgs(claude.kind ?? "claude", useOf(meta)),
			...extra,
			mode === "new" ? "--session-id" : "--resume",
			id,
		];
		const run = isSandboxed(meta)
			? await this.#boxed(meta, claude, args, env)
			: { bin: claude.bin, args, env, box: undefined };
		const child = spawn(run.bin, run.args, {
			cwd,
			env: run.env,
			detached: true,
			stdio: ["pipe", out.fd, err.fd],
		});
		// Listen before any await: "spawn" fires on the next tick.
		const spawning = new Promise<Error | undefined>((resolve) => {
			child.once("spawn", () => resolve(undefined));
			child.once("error", resolve);
		});
		await out.close();
		await err.close();
		const spawned = await spawning;
		if (spawned) throw new Error(`spawn ${run.bin}: ${spawned.message}`);

		// Only this process's own fields over what is on disk (a new session
		// may have nothing there yet).
		await this.#updateMeta(id, (now) => {
			const { setupPending: _, ...base } = now ?? meta;
			return {
				...base,
				...(meta.tokenHash && { tokenHash: meta.tokenHash }),
				pid: child.pid,
			};
		});

		const pending: Live["pending"] = new Map();
		// Nobody watches these: ticket sessions, workers and the weekly check
		// (see autoAnswer).
		const weekly = meta.planner?.weekly === true;
		const unattended =
			meta.ticket !== undefined || meta.parent !== undefined || weekly;
		const tail = new Tail(outPath, at, (seq, bytes) => {
			const event = toEvent(bytes, this.#maxLine);
			const asked = trackPending(pending, seq, event);
			const auto = asked && unattended;
			if (auto) {
				const reply = autoAnswer(
					asked.req,
					weekly ? "weekly" : meta.manager ? "manager" : "worker",
				);
				// No state hint for it: answer() sends one, so no list shows it waiting.
				// After this callback: live is set and the request is pending.
				queueMicrotask(() =>
					this.answer({ sessionId: id, requestId: asked.id, ...reply }).catch(
						() => {},
					),
				);
			}
			const type = (event as { type?: unknown } | null)?.type;
			/** A turn began without a send: list() says busy now. */
			let started = false;
			const now = Date.now();
			live.lastLine = { seq, at: now };
			const activityChanged = live.activity.push(event, now);
			const left = leftQueue(event);
			if (left) live.unread.delete(left);
			if (type === "result") {
				if (live.afterTurn) {
					live.child.stdin?.write(live.afterTurn);
					live.afterTurn = undefined;
				} else live.busy = false;
				const doneAt = new Date().toISOString();
				void this.#updateMeta(id, async (m) => {
					const size = (await stat(outPath).catch(() => undefined))?.size;
					const failed = resultError(event) !== undefined;
					return (
						m && {
							...m,
							continued: failed ? m.continued : undefined,
							doneAt,
							doneSize: size,
						}
					);
				}).catch(() => {});
			}
			// A message queued behind an interrupted turn runs by itself after
			// it, and a finished background task starts a turn with no message.
			else if (startsCommand(event) || startsTurn(event)) {
				started = !live.busy;
				live.busy = true;
				if (started) this.#turnBegan(id);
			} else if (type === "control_response") {
				const r = (event as { response?: Record<string, unknown> }).response;
				const rid = r?.request_id;
				if (typeof rid === "string") live.controls.get(rid)?.(r);
			}
			this.#on.event(id, seq, event);
			if (
				type === "result" ||
				started ||
				activityChanged ||
				(type === "control_request" && !auto) ||
				type === "control_cancel_request"
			)
				this.#on.state?.(id);
			if (type === "result" || type === "control_request") live.wake();
		});
		const watcher =
			run.box && watchSettings(run.box, (path) => this.#sealAgain(live, path));
		const exited = new Promise<void>((resolve) => {
			child.once("exit", async (code, signal) => {
				watcher?.close();
				// What a sandboxed claude left running: its /tmp may go now.
				if (isSandboxed(meta) && child.pid)
					try {
						process.kill(-child.pid, "SIGKILL");
					} catch {}
				await tail.stop();
				this.#live.delete(id);
				for (const done of [...live.controls.values()]) done(undefined);
				this.#on.exit(id, code, signal, live.busy && !live.ending);
				live.wake();
				resolve();
			});
		});
		const waiters = new Set<() => void>();
		const live: Live = {
			id,
			cwd,
			child,
			tail,
			exited,
			pending,
			asksToEdit: asks,
			busy: false,
			unread: new Set(),
			activity: new ActivityTracker(),
			waiters,
			controls: new Map(),
			wake: () => {
				for (const w of [...waiters]) w();
			},
		};
		this.#live.set(id, live);
		child.stdin?.on("error", () => {});
		return live;
	}

	has(id: string): boolean {
		return this.#live.has(id);
	}

	/**
	 * Deletes the sessions archived longer than `days` ago (FOX-108, see
	 * expiredGroups): each one's sessions/<id>/ and its worktree dir (forced;
	 * the branch stays). A group with a claude attached to any member is
	 * left for this time. Returns what went.
	 */
	async removeExpired(
		days: number,
	): Promise<{ sessions: string[]; worktrees: string[] }> {
		const out = { sessions: [] as string[], worktrees: [] as string[] };
		if (days <= 0) return out;
		const ids = await readdir(this.#dir).catch(() => [] as string[]);
		const metas = new Map<string, Meta>();
		const candidates = [];
		for (const id of ids.filter(isSessionId)) {
			await this.#metaWrites.get(id)?.catch(() => {});
			const meta = await this.#meta(id);
			if (!meta) continue;
			metas.set(id, meta);
			const st = await stat(join(this.#dir, id, "out.jsonl")).catch(
				() => undefined,
			);
			candidates.push({
				id,
				parent: meta.parent,
				archivedAt: meta.archivedAt,
				marked: meta.marked,
				lastActivity: st?.mtime.toISOString() ?? meta.createdAt,
			});
		}
		for (const group of expiredGroups(candidates, days, Date.now())) {
			// Marked since the read above: deleting the groups before it can take a while.
			if ((await this.#meta(group.at(-1) as string))?.marked) continue;
			const attached = await Promise.all(group.map((id) => this.hasClaude(id)));
			if (attached.some(Boolean)) {
				this.#log?.(
					`cleanup: ${group.at(-1)} left for now, a claude is attached`,
				);
				continue;
			}
			for (const id of group) {
				const wt = metas.get(id)?.worktree;
				if (wt && (await dropWorktreeDir(wt))) out.worktrees.push(wt.path);
				await removeTree(join(this.#dir, id));
				this.#tailChecked.delete(id);
				out.sessions.push(id);
			}
		}
		return out;
	}

	/** What `list()` says about one session; undefined when it is not on disk. */
	async info(id: string): Promise<SessionInfo | undefined> {
		// A result's doneAt may still be on its way to disk.
		await this.#metaWrites.get(id)?.catch(() => {});
		const meta = await this.#meta(id);
		if (!meta) return;
		const live = this.#live.get(id);
		const st = await stat(join(this.#dir, id, "out.jsonl")).catch(
			() => undefined,
		);
		const doneAt = live
			? meta.doneAt
			: ((st && (await this.#untailedDone(id, meta, st))) ?? meta.doneAt);
		const asks = live ? [...live.pending.keys()] : [];
		const askId = asks.at(-1);
		const lastActivity = st?.mtime.toISOString() ?? meta.createdAt;
		const leftover = this.#leftover(meta);
		const running = Boolean(live) || this.#settingUp.has(id) || leftover;
		const busy = live?.busy || leftover;
		// A claude attached again shows it, before it writes anything.
		const archived =
			!running && !!meta.archivedAt && meta.archivedAt >= lastActivity;
		// A question shows its own card instead.
		const now = Date.now();
		const activity =
			live && !asks.length ? live.activity.activity(now) : undefined;
		const last = live?.lastLine;
		const backgroundTasks = live?.activity.backgroundTasks;
		return {
			sessionId: id,
			cwd: meta.cwd,
			repo:
				meta.concept || meta.report
					? ""
					: (meta.worktree?.repo ?? repoOf(meta) ?? meta.cwd),
			createdAt: meta.createdAt,
			lastActivity,
			...(archived && { archived }),
			...(archived &&
				(await this.#archivedAlone(meta)) && { archivedAlone: true }),
			...(meta.marked && { marked: true }),
			title: meta.title ?? "",
			running,
			...(this.#settingUp.has(id) && { setup: true }),
			waiting: Boolean(live?.pending.size),
			busy,
			...(doneAt && { doneAt }),
			...(meta.stopped && !busy && { stopped: meta.stopped }),
			...(askId && { askId, asks }),
			...(meta.manager && { manager: true }),
			...(meta.planner && { planner: true }),
			...(meta.parent && { parent: meta.parent }),
			...(meta.ticket && !meta.parent && { ticket: meta.ticket }),
			...(isPlain(meta) && {
				ticketAccess: meta.ticketDrafts ? "granted" : "available",
			}),
			...(activity && {
				activity: {
					...activity,
					...(last && {
						quiet: { seq: last.seq, ms: Math.max(0, now - last.at) },
					}),
				},
			}),
			...(backgroundTasks && { backgroundTasks }),
			...(meta.worktree && {
				worktree: {
					branch: meta.worktree.branch,
					base: meta.worktree.base,
					path: meta.worktree.path,
					removed: Boolean(meta.worktree.removed),
				},
			}),
		};
	}

	/** Every session on disk, newest first. */
	async list(): Promise<SessionInfo[]> {
		const ids = await readdir(this.#dir).catch(() => [] as string[]);
		const out: SessionInfo[] = [];
		for (const id of ids.filter(isSessionId)) {
			const s = await this.info(id);
			if (s) out.push(s);
		}
		const listed = new Set(out.map((s) => s.sessionId));
		for (const id of this.#tailChecked.keys())
			if (!listed.has(id)) this.#tailChecked.delete(id);
		return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	}

	/**
	 * Events from `fromSeq` on, numbered exactly as the live stream numbers
	 * them. Pages by size; the transcript on disk is the source of truth.
	 */
	async history(id: string, fromSeq: number): Promise<SessionHistory> {
		const events: SessionHistory["events"] = [];
		let end = 0;
		let bytes = 0;
		let more = false;
		for await (const { seq, line } of this.#lines(id)) {
			if (seq >= fromSeq) {
				const { event, size } = this.#outgoing(line);
				if (events.length > 0 && bytes + size > this.#historyBytes) {
					more = true;
					break;
				}
				events.push({ seq, event });
				bytes += size;
			}
			end = seq + 1;
		}
		return { sessionId: id, events, nextSeq: Math.max(fromSeq, end), more };
	}

	/**
	 * The page of events that ends just before `before` ("end": the newest),
	 * sized as history()'s. The newest one also says what older lines leave open.
	 */
	async historyBefore(
		id: string,
		before: number | "end",
	): Promise<SessionHistory> {
		// What claude waits on, as of now: later changes reach the page live.
		const live = before === "end" ? this.#live.get(id) : undefined;
		const busy =
			live?.busy === true || (before === "end" && (await this.isLeftover(id)));
		const waiting = [...(live?.pending.values() ?? [])];
		// The newest lines, about a page of them, so a long file is not kept.
		const kept: { seq: number; line: string; size: number; held: boolean }[] =
			[];
		let keptBytes = 0;
		let held = false;
		let nextSeq = 0;
		for await (const { seq, line } of this.#lines(id)) {
			if (before !== "end" && seq >= before) break;
			const size = Math.min(Buffer.byteLength(line), this.#maxLine);
			kept.push({ seq, line, size, held });
			keptBytes += size;
			while (kept.length > 1 && keptBytes > this.#historyBytes)
				keptBytes -= kept.shift()?.size ?? 0;
			if (HOLDS_NEXT.test(line)) held = true;
			else if (held && MESSAGE_LINE.test(line)) held = false;
			nextSeq = seq + 1;
		}
		const events: SessionHistory["events"] = [];
		let bytes = 0;
		let first = kept.length;
		while (first > 0) {
			const { seq, line } = kept[first - 1];
			const { event, size } = this.#outgoing(line);
			if (events.length > 0 && bytes + size > this.#historyBytes) break;
			events.unshift({ seq, event });
			bytes += size;
			first--;
		}
		// Left to the older page, with the line they belong to.
		while (events.length > 1 && kept[first].held) {
			events.shift();
			first++;
		}
		const from = events[0]?.seq ?? 0;
		return {
			sessionId: id,
			events,
			nextSeq,
			more: from > 0,
			...(before === "end" && {
				open: {
					busy,
					asks: waiting
						.filter((a) => a.seq < from)
						.map(({ seq, event }) => ({ seq, event })),
				},
			}),
		};
	}

	/** out.jsonl's lines with their seq, numbered as the live stream numbers them. */
	async *#lines(id: string): AsyncGenerator<{ seq: number; line: string }> {
		if (!isSessionId(id) || !(await this.#meta(id)))
			throw new Error(`no such session: ${id}`);
		// A worktree session's out.jsonl appears only once its
		// .fox/worktree-setup has run and claude starts: until then the
		// history is empty, not an error. Other read errors still throw.
		const file = await open(join(this.#dir, id, "out.jsonl")).catch(
			(err: NodeJS.ErrnoException) => {
				if (err.code === "ENOENT") return undefined;
				throw err;
			},
		);
		if (!file) return;
		const input = file.createReadStream();
		const rl = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
		try {
			let seq = 0;
			for await (const line of rl) if (line.trim()) yield { seq: seq++, line };
		} finally {
			rl.close();
			input.destroy(); // closes the file handle after an early break
		}
	}

	/** A line as the page gets it, and how big that is. */
	#outgoing(line: string): { event: unknown; size: number } {
		const raw = Buffer.from(line);
		const event = toEvent(raw, this.#maxLine);
		// A fitted image line can be up to MAX_EVENT.
		const size =
			raw.length > this.#maxLine
				? Buffer.byteLength(JSON.stringify(event))
				: raw.length;
		return { event, size };
	}

	/**
	 * What closing would affect (see SessionInspectRequest): state, and for
	 * worktrees the uncommitted files and commits not yet in base.
	 */
	async inspect(id?: string): Promise<InspectItem[]> {
		const all = await this.list();
		if (id && !all.some((s) => s.sessionId === id))
			throw new Error(`no such session: ${id}`);
		const picked = id
			? [
					...all.filter((s) => s.parent === id),
					...all.filter((s) => s.sessionId === id),
				]
			: [
					// Workers first, so a manager closes after its workers.
					...all.filter((s) => s.parent),
					...all.filter((s) => !s.parent),
				].filter((s) => s.running || (s.worktree && !s.worktree.removed));
		const out: InspectItem[] = [];
		// By repo: the hub is asked once for each.
		const squashes = new Map<string, Squash[]>();
		for (const s of picked) {
			const meta = await this.#meta(s.sessionId);
			const item: InspectItem = {
				sessionId: s.sessionId,
				title: s.title,
				state: await this.stateWithLeftover(s.sessionId),
				...(s.manager && { manager: true }),
				...(s.planner && { planner: true }),
				...(s.parent && { parent: s.parent }),
			};
			if (meta?.worktree) {
				const { repo, removed } = meta.worktree;
				if (!removed && !squashes.has(repo))
					squashes.set(repo, await this.#squashes(meta.worktree));
				const st = await worktreeStatus(
					meta.worktree,
					squashes.get(repo),
				).catch(() => ({
					dirty: [] as string[],
					ahead: 0,
					missing: true,
				}));
				item.worktree = {
					branch: meta.worktree.branch,
					base: meta.worktree.base,
					removed: Boolean(meta.worktree.removed),
					dirty: st.dirty.slice(0, 20),
					ahead: st.ahead,
					...(st.missing && { missing: true }),
				};
			}
			out.push(item);
		}
		return out;
	}

	/** `$FOX_ART_DIR` of an art ticket's session. */
	artDir(id: string): string {
		return join(this.#dir, id, "art");
	}

	/** The session whose live claude was given `token`, if any. */
	async sessionByToken(token: string): Promise<
		| {
				id: string;
				manager: boolean;
				planner: boolean;
				/** See Meta.planner; `rev` 0, never a stored one, when it has none. */
				planConcept?: ConceptAt;
				/** Allowed to draft tickets (FOX-145). */
				drafter: boolean;
				ticket?: number;
				/** Its ticket's kind; absent = feature. */
				kind?: TicketKind;
				cwd: string;
				/** A manager's worker. */
				parent?: string;
				/** The repo whose deploy script it may propose (FOX-131). */
				deployScript?: string;
				/** The repo whose followups it may change (FOX-362). */
				triage?: string;
				/** See Meta.concept (FOX-138). */
				concept?: ConceptRef;
				/** See Meta.refRevs. */
				refRevs?: Record<string, number>;
		  }
		| undefined
	> {
		const hash = hashToken(token);
		const ids = await readdir(this.#dir).catch(() => [] as string[]);
		for (const id of ids.filter(isSessionId)) {
			const m = await this.#meta(id);
			if (m && (m.tokenHash ?? m.manager?.tokenHash) === hash)
				return {
					id,
					manager: Boolean(m.manager),
					planner: Boolean(m.planner),
					...(m.planner?.concept !== undefined && {
						planConcept: {
							id: m.planner.concept,
							rev: m.planner.conceptRev ?? 0,
						},
					}),
					drafter: Boolean(m.ticketDrafts),
					...(m.ticket && { ticket: m.ticket }),
					...(m.kind && { kind: m.kind }),
					...(m.parent && { parent: m.parent }),
					...(m.deployScript && { deployScript: m.deployScript.repo }),
					...(m.triage && { triage: m.triage.repo }),
					...(m.concept && { concept: m.concept }),
					...(m.refRevs && { refRevs: m.refRevs }),
					cwd: m.cwd,
				};
		}
		return undefined;
	}

	/**
	 * The version of its concept session `id` recorded or read last (FOX-138):
	 * see Meta.concept and Meta.planner.
	 */
	async bindConcept(id: string, concept: ConceptAt) {
		await this.#updateMeta(id, (m) =>
			m?.planner
				? { ...m, planner: { ...m.planner, conceptRev: concept.rev } }
				: m && { ...m, concept },
		);
	}

	/** Session `id` read or wrote version `rev` of `ref`: see Meta.refRevs. */
	async bindRef(id: string, ref: string, rev: number) {
		await this.#updateMeta(
			id,
			(m) => m && { ...m, refRevs: { ...m.refRevs, [ref]: rev } },
		);
	}

	/** The manager session whose live claude was given `token`, if any. */
	async managerByToken(token: string): Promise<string | undefined> {
		const s = await this.sessionByToken(token);
		return s?.manager ? s.id : undefined;
	}

	/** Parent (manager) of a session, read from disk. */
	async parentOf(id: string): Promise<string | undefined> {
		return isSessionId(id) ? (await this.#meta(id))?.parent : undefined;
	}

	/** Whether a session is a planner. */
	async isPlanner(id: string): Promise<boolean> {
		return isSessionId(id) && Boolean((await this.#meta(id))?.planner);
	}

	/** Whether a session is the weekly check's planner (FOX-261). */
	async isWeekly(id: string): Promise<boolean> {
		return (await this.#meta(id))?.planner?.weekly === true;
	}

	/**
	 * Where to ask claude for session `id`'s slash commands. That claude is not
	 * in the sandbox and runs what the dir's settings name: for a sandboxed
	 * session never a dir it can write, but the repo's clone (FOX-316).
	 */
	async commandsDir(id: string): Promise<string | undefined> {
		const meta = isSessionId(id) ? await this.#meta(id) : undefined;
		if (!meta || !isSandboxed(meta)) return meta?.cwd;
		return meta.worktree?.repo ?? projectDir(meta);
	}

	/** Whether session `id`'s claude runs slash commands (REPORT_ARGS turns them off). */
	async takesCommands(id: string): Promise<boolean> {
		return !(await this.#meta(id))?.report;
	}

	/** Working directory of a session. */
	async cwdOf(id: string): Promise<string | undefined> {
		return isSessionId(id) ? (await this.#meta(id))?.cwd : undefined;
	}

	/** Ticket a session works on. */
	async ticketOf(id: string): Promise<number | undefined> {
		return isSessionId(id) ? (await this.#meta(id))?.ticket : undefined;
	}

	/**
	 * A session started on a ticket by startTicket (the ticket session, or a
	 * manager from before), with a verified authorization: its ticket and
	 * authorization id. Undefined for every other session.
	 */
	async authorizedTicketSession(
		id: string,
	): Promise<
		{ ticket: number; authorization: string; startText?: string } | undefined
	> {
		if (!isSessionId(id)) return undefined;
		const m = await this.#meta(id);
		return m?.ticket && !m.parent && m.authorization
			? {
					ticket: m.ticket,
					authorization: m.authorization,
					...(m.startText && { startText: m.startText }),
				}
			: undefined;
	}

	/** A turn begins: no stop and no unsent message any more. */
	#turnBegan(id: string) {
		void this.clearStopped(id).catch(() => {});
	}

	/** Nothing is stopped or unsent any more: a turn began or is due, or the session was closed. */
	async clearStopped(id: string) {
		let was = false;
		await this.#updateMeta(id, (m) => {
			if (!m?.stopped && !m?.unsent) return undefined;
			was = true;
			return { ...m, stopped: undefined, unsent: undefined };
		});
		if (!was) return;
		this.#on.goesOn?.();
		this.#on.state?.(id);
	}

	/**
	 * An error stopped the session's last turn (FOX-357; `exited`: no `result`
	 * came). Undefined when a new turn runs already or a message is queued.
	 */
	async markStopped(
		id: string,
		reason: string,
		exited: boolean,
	): Promise<{ stop: ErrorStop; continued: boolean } | undefined> {
		let out: { stop: ErrorStop; continued: boolean } | undefined;
		await this.#updateMeta(id, (m) => {
			const s = this.#live.get(id);
			if (!m || s?.busy || s?.unread.size) return undefined;
			// Its ticket was cancelled or moved away; a queued resume may still come.
			if (m.worktree?.removed) return undefined;
			const at = exited || !m.doneAt ? new Date().toISOString() : m.doneAt;
			const stop = { reason, at };
			out = { stop, continued: m.continued === true };
			return { ...m, stopped: stop, doneAt: at };
		});
		return out;
	}

	/** Keeps a message that could not be sent. False when a new turn runs already. */
	async keepUnsent(id: string, text: string): Promise<boolean> {
		let kept = false;
		await this.#updateMeta(id, (m) => {
			if (!m || this.#live.get(id)?.busy) return undefined;
			kept = true;
			return { ...m, unsent: text };
		});
		return kept;
	}

	async unsentOf(id: string): Promise<string | undefined> {
		await this.#metaWrites.get(id)?.catch(() => {});
		return (await this.#meta(id))?.unsent;
	}

	async stopOf(id: string): Promise<ErrorStop | undefined> {
		await this.#metaWrites.get(id)?.catch(() => {});
		return isSessionId(id) ? (await this.#meta(id))?.stopped : undefined;
	}

	/** Whether a session stopped by an error may still go on by itself. */
	async mayContinue(id: string): Promise<boolean> {
		return !(await this.#meta(id))?.continued && !(await this.refused(id));
	}

	/** Kept before the message goes out, so a restart in between never sends a second one. */
	async markContinued(id: string) {
		await this.#patchMeta(id, { continued: true });
	}

	/** The stops of the sessions their tickets work in. */
	async ticketStops(): Promise<TicketStop[]> {
		const out: TicketStop[] = [];
		const ids = await readdir(this.#dir).catch(() => [] as string[]);
		for (const id of ids.filter(isSessionId)) {
			await this.#metaWrites.get(id)?.catch(() => {});
			const m = await this.#meta(id);
			if (!m?.stopped || !m.ticket || m.parent || m.worktree?.removed) continue;
			if ((await this.ticketSession(m.ticket)) !== id) continue;
			out.push({ ticket: m.ticket, sessionId: id, ...m.stopped });
		}
		return out;
	}

	/** Ticket sessions (startTicket's) in a turn now, or being set up for one (FOX-262). */
	async ticketTurns(): Promise<string[]> {
		const ids = [...this.#settingUp.keys()];
		for (const [id, s] of this.#live) if (s.busy) ids.push(id);
		const out: string[] = [];
		for (const id of ids)
			if (await this.authorizedTicketSession(id)) out.push(id);
		return out;
	}

	/** Resolves once the session's worktree setup, if one runs, is over. */
	async setUp(id: string) {
		await this.#settingUp.get(id);
	}

	/**
	 * FOX-185: ticket sessions (startTicket's, the one its ticket works in)
	 * with no claude whose last turn has no `result`: killed mid-turn; or was
	 * stopped by an error, or has a message that could not be sent, and has
	 * not gone on yet (FOX-357, FOX-370); or was killed during its worktree
	 * setup, before claude started (FOX-389). Each with its agent (agentOf knows
	 * only sessions this process ran).
	 */
	async cutOffTicketSessions(): Promise<Map<string, string | undefined>> {
		const out = new Map<string, string | undefined>();
		const ids = await readdir(this.#dir).catch(() => [] as string[]);
		for (const id of ids.filter(isSessionId)) {
			const m = await this.#meta(id);
			if (!m?.ticket || !m.authorization || !m.worktree || m.worktree.removed)
				continue;
			if (this.#live.has(id) || (m.pid && claudeAlive(m.pid, id))) continue;
			if ((await this.ticketSession(m.ticket)) !== id) continue;
			const goesOnStill = (m.stopped || m.unsent) && !m.continued;
			if (goesOnStill || m.setupPending || (await this.#endsMidTurn(id)))
				out.set(id, m.agent);
		}
		return out;
	}

	/**
	 * Whether out.jsonl has a turn begun after its last `result` (or no
	 * result at all). No file: claude never started (killed during worktree
	 * setup), so there is no turn to go on with.
	 */
	async #endsMidTurn(id: string): Promise<boolean> {
		return (await this.lastTurn(id))?.open === true;
	}

	/** `open`: no `result` came; `error`: why its last `result` failed. */
	async lastTurn(
		id: string,
	): Promise<{ open: boolean; error?: string } | undefined> {
		const file = join(this.#dir, id, "out.jsonl");
		if (!existsSync(file)) return undefined;
		let open = true;
		let error: string | undefined;
		const rl = createInterface({
			input: createReadStream(file),
			crlfDelay: Number.POSITIVE_INFINITY,
		});
		for await (const line of rl) {
			try {
				const e = JSON.parse(line);
				if (e?.type === "result") {
					open = false;
					error = resultError(e);
				} else if (startsCommand(e) || startsTurn(e)) open = true;
			} catch {}
		}
		return { open, error: open ? undefined : error };
	}

	/**
	 * The session working on `ticket` on this runner: newest worktree
	 * session bound to it, not a worker, worktree still on disk. A ticket
	 * back to ready continues there.
	 */
	async ticketSession(
		ticket: number,
		/** Sessions it may not go back to (FOX-65: from before a reassign). */
		skip: readonly string[] = [],
		known?: readonly string[],
	): Promise<string | undefined> {
		let best: Meta | undefined;
		for (const id of known ?? (await this.ticketSessions(ticket))) {
			const m = await this.#meta(id);
			if (
				m?.ticket === ticket &&
				!skip.includes(id) &&
				!m.parent &&
				!m.manager &&
				m.worktree &&
				!m.worktree.removed &&
				existsSync(m.worktree.path) &&
				(!best || m.createdAt > best.createdAt)
			)
				best = m;
		}
		return best?.id;
	}

	/** A new start authorization (auto-resume follows it) and the ticket's weight, kind and repo for a ticket session that continues. */
	async setAuthorization(
		id: string,
		authorization: string,
		weight: Weight,
		kind: TicketKind = "feature",
		repo?: string,
	) {
		await this.#updateMeta(id, (m) => {
			if (!m) throw new Error(`no such session: ${id}`);
			const { kind: _, ...rest } = m;
			return {
				...rest,
				authorization,
				weight,
				...(kind !== "feature" && { kind }),
				...(repo && { repo }),
			};
		});
	}

	/**
	 * Whether the ticket session has to be sent the whole spec (hash `hash`)
	 * again (FOX-291), and why: it changed since the session last had it, or
	 * the session may not know it any more (compacted since, or it is not known
	 * what it had). `at` is what to tell `specSent` once it was sent.
	 */
	async specNeeded(
		id: string,
		hash: string,
	): Promise<{ why: SpecAgain; at: number } | undefined> {
		const meta = await this.#meta(id);
		// Its claude never started: there is no output yet, and `send` says why.
		if (meta?.setupPending) return undefined;
		const had = meta?.spec;
		const out = join(this.#dir, id, "out.jsonl");
		const at = (await stat(out)).size;
		if (had && had.hash !== hash) return { why: "changed", at };
		if (!had || (await this.#hasSystemLine(id, COMPACTED, had.at)))
			return { why: "lost", at };
		return undefined;
	}

	/** The whole spec was sent to the session. */
	async specSent(id: string, spec: SpecSent) {
		await this.#patchMeta(id, { spec });
	}

	/** Worktree of a session (branch, repo, path), if it has one on disk. */
	async worktreeOf(id: string): Promise<Worktree | undefined> {
		if (!isSessionId(id)) return undefined;
		const w = (await this.#meta(id))?.worktree;
		return w && !w.removed ? w : undefined;
	}

	/** Every session bound to `ticket` (ticket session, workers, old managers). */
	async ticketSessions(ticket: number): Promise<string[]> {
		const out: string[] = [];
		for (const id of (await readdir(this.#dir).catch(() => [])).filter(
			isSessionId,
		))
			if ((await this.#meta(id))?.ticket === ticket) out.push(id);
		return out;
	}

	/**
	 * FOX-102: whether a session of ticket `ticket` is left here to clean
	 * up: one not archived, or with a worktree not removed.
	 */
	async leftOf(ticket: number, known?: readonly string[]): Promise<boolean> {
		for (const id of known ?? (await this.ticketSessions(ticket))) {
			const m = await this.#meta(id);
			if (m && (!m.archivedAt || (m.worktree && !m.worktree.removed)))
				return true;
		}
		return false;
	}

	/** The repo a manager or planner is about (drafts default to it). */
	async repoOf(id: string): Promise<string | undefined> {
		if (!isSessionId(id)) return undefined;
		const m = await this.#meta(id);
		return m && repoOf(m);
	}

	/** Project dir of a manager or planner session. */
	async repoDirOf(id: string): Promise<string | undefined> {
		if (!isSessionId(id)) return undefined;
		const m = await this.#meta(id);
		return m && projectDir(m);
	}

	state(id: string): WorkerState {
		if (this.#settingUp.has(id)) return "busy";
		const s = this.#live.get(id);
		if (!s) return "exited";
		if (s.pending.size) return "waiting";
		return s.busy ? "busy" : "idle";
	}

	/** `state`, with a claude left alive from before a restart as busy. */
	async stateWithLeftover(id: string): Promise<WorkerState> {
		return (await this.isLeftover(id)) ? "busy" : this.state(id);
	}

	/**
	 * What a waiting session is blocked on, for its manager: tool name and a
	 * short summary of the input (AskUserQuestion: the question texts).
	 */
	pendingQuestions(id: string): { tool: string; input: string }[] {
		const s = this.#live.get(id);
		if (!s) return [];
		return [...s.pending.values()].map(({ toolName, input }) => ({
			tool: toolName,
			input: summarizeInput(toolName, input),
		}));
	}

	/**
	 * Resolves once the session is no longer busy (its turn ended, it asks a
	 * question, or claude exited), or after `timeoutMs`.
	 */
	async waitIdle(
		id: string,
		timeoutMs: number,
	): Promise<WorkerState | "timeout"> {
		const deadline = Date.now() + timeoutMs;
		const setup = this.#settingUp.get(id);
		if (setup) {
			const done = await Promise.race([
				setup.then(() => true),
				new Promise<false>((r) => setTimeout(() => r(false), timeoutMs)),
			]);
			if (!done) return "timeout";
		}
		while (await this.isLeftover(id)) {
			const left = deadline - Date.now();
			if (left <= 0) return "timeout";
			await new Promise((r) => setTimeout(r, Math.min(left, LEFTOVER_LOOK_MS)));
		}
		const s = this.#live.get(id);
		if (!s || this.state(id) !== "busy") return this.state(id);
		return new Promise((resolve) => {
			const done = (r: WorkerState | "timeout") => {
				clearTimeout(timer);
				s.waiters.delete(check);
				resolve(r);
			};
			const check = () => {
				const st = this.state(id);
				if (st !== "busy") done(st);
			};
			const left = Math.max(1, deadline - Date.now());
			const timer = setTimeout(() => done("timeout"), left);
			s.waiters.add(check);
		});
	}

	/** out.jsonl's lines from byte `start` on; none while its claude never started (no file). */
	async *#outLines(id: string, start = 0): AsyncGenerator<string> {
		const file = await open(join(this.#dir, id, "out.jsonl")).catch(
			(e: NodeJS.ErrnoException) => {
				if (e.code === "ENOENT") return undefined;
				throw e;
			},
		);
		if (!file) return;
		const input = file.createReadStream({ start });
		try {
			yield* createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
		} finally {
			input.destroy();
		}
	}

	/**
	 * The images the owner sent in the session, oldest first (FOX-97): the
	 * image blocks of claude's replay of each owner message in out.jsonl.
	 * Tool results, a subagent's lines and claude's own (synthetic) user
	 * lines are not the owner's; an image left out of the transcript
	 * (`omitted`) has no data and is skipped.
	 */
	async ownerImages(id: string): Promise<ImageAttachment[]> {
		if (!isSessionId(id)) return [];
		const images: ImageAttachment[] = [];
		for await (const line of this.#outLines(id)) {
			if (!line.includes('"image"')) continue;
			try {
				const e = JSON.parse(line);
				if (e?.type !== "user" || e.isSynthetic || e.parent_tool_use_id)
					continue;
				const content = e.message?.content;
				if (!Array.isArray(content)) continue;
				for (const c of content) {
					const src = c?.type === "image" ? c.source : undefined;
					if (
						src?.type === "base64" &&
						typeof src.media_type === "string" &&
						typeof src.data === "string"
					)
						images.push({ mediaType: src.media_type, data: src.data });
				}
			} catch {}
		}
		return images;
	}

	/**
	 * Whether Claude's safeguards refused a turn of the session for good: a
	 * top-level `system` / `model_refusal_no_fallback` line in its output.
	 * The CLI then refuses every later message of that session too, so it
	 * cannot go on. (A `model_refusal_fallback` alone is a retry on another
	 * model, which may get through.) Only parsed lines count, never the
	 * string inside a tool result.
	 */
	async refused(id: string): Promise<boolean> {
		return isSessionId(id) && (await this.#hasSystemLine(id, REFUSED_SUBTYPE));
	}

	/** Whether the session's output has a `system` line of `subtype` from byte `start` on. */
	async #hasSystemLine(
		id: string,
		subtype: string,
		start = 0,
	): Promise<boolean> {
		for await (const line of this.#outLines(id, start)) {
			if (!line.includes(subtype)) continue;
			try {
				if (isSystem(JSON.parse(line), subtype)) return true;
			} catch {}
		}
		return false;
	}

	/** Text of the session's last `result` event, from the transcript. */
	async lastResult(id: string): Promise<string | undefined> {
		if (!isSessionId(id)) return undefined;
		let last: string | undefined;
		for await (const line of this.#outLines(id)) {
			if (!line.includes('"result"')) continue;
			try {
				const e = JSON.parse(line);
				if (e?.type === "result")
					last =
						typeof e.result === "string" ? e.result : JSON.stringify(e.result);
			} catch {}
		}
		return last;
	}

	/**
	 * USD and tokens a session has used so far, from the `result` events in
	 * its out.jsonl (see `addCost`, `foldTokens`), and its turns and peak
	 * context from the assistant events (`foldTurn`, FOX-114). Recomputed
	 * from the file, so turns that ended while the runner was down count too.
	 */
	async usage(
		id: string,
	): Promise<{ usd: number; tokens: Tokens } & Required<ContextStats>> {
		const { last: _, ...u } = await this.#usage(id);
		return u;
	}

	/** `usage`, with the last total_cost_usd the session reported. */
	async #usage(id: string) {
		const c = { total: 0, last: 0 };
		const t = { total: zeroTokens(), last: zeroTokens() };
		const turns: TurnStats = { ids: new Set(), peakContext: 0 };
		const done = () => ({
			last: c.last,
			usd: c.total,
			tokens: t.total,
			turns: turns.ids.size,
			peakContext: turns.peakContext,
		});
		if (!isSessionId(id)) return done();
		for await (const line of this.#outLines(id)) {
			// Results carry total_cost_usd, turns their message's usage.
			if (!line.includes('"total_cost_usd"') && !line.includes('"usage"'))
				continue;
			try {
				const e = JSON.parse(line);
				if (e?.type === "assistant") foldTurn(turns, e);
				if (e?.type !== "result") continue;
				addCost(c, e.total_cost_usd);
				foldTokens(t, modelTokens(e.modelUsage));
			} catch {}
		}
		return done();
	}

	/**
	 * What `ticket`'s sessions on this runner used: the whole and each
	 * session's share with its role (FOX-98).
	 */
	async ticketUsage(
		ticket: number,
		known?: readonly string[],
	): Promise<{ usd: number; tokens: Tokens; sessions: SessionUsage[] }> {
		const sessions: SessionUsage[] = [];
		for (const id of known ?? (await this.#idsOn(ticket))) {
			const m = await this.#meta(id);
			if (!m) continue;
			const role: UsageRole = m.parent
				? "worker"
				: m.manager
					? "manager"
					: "ticket";
			sessions.push({ session: id, role, ...(await this.usage(id)) });
		}
		return {
			usd: sessions.reduce((a, u) => a + u.usd, 0),
			tokens: sessions.reduce((a, u) => addTokens(a, u.tokens), zeroTokens()),
			sessions,
		};
	}

	/** Every ticket with a session on this runner → its sessions, in one scan. */
	async idsByTicket(): Promise<Map<number, string[]>> {
		const ids = await readdir(this.#dir).catch(() => [] as string[]);
		const out = new Map<number, string[]>();
		for (const id of ids.filter(isSessionId)) {
			const t = (await this.#meta(id))?.ticket;
			if (!t) continue;
			const of = out.get(t);
			if (of) of.push(id);
			else out.set(t, [id]);
		}
		return out;
	}

	/**
	 * A turn that ended while no runner tailed it (the runner died mid-turn
	 * and its claude finished alone): out.jsonl grew past meta's doneSize
	 * and ends in a `result`. Its time is the file's mtime; it is saved, and
	 * each size is looked at once. A session from before #8 (no doneSize)
	 * only gets its doneSize: its old turns are not news.
	 */
	async #untailedDone(
		id: string,
		meta: Meta,
		/** out.jsonl's stat, when the caller already has it. */
		known?: Stats,
	): Promise<string | undefined> {
		const path = join(this.#dir, id, "out.jsonl");
		const st = known ?? (await stat(path).catch(() => undefined));
		if (!st || st.size <= (meta.doneSize ?? 0)) return;
		if (this.#tailChecked.get(id) === st.size) return;
		let doneAt: string | undefined;
		// In the queue: a tailed result's doneSize written meanwhile wins.
		await this.#updateMeta(id, async (m) => {
			if (!m || st.size <= (m.doneSize ?? 0)) return;
			if (m.doneSize === undefined) return { ...m, doneSize: st.size };
			if ((await lastEvent(path))?.type !== "result") return;
			doneAt = new Date(st.mtimeMs).toISOString();
			return { ...m, doneAt, doneSize: st.size };
		})
			// Looked at only once it worked; a failed read or write is tried again.
			.then(() => this.#tailChecked.set(id, st.size))
			.catch(() => {});
		return doneAt;
	}
	#tailChecked = new Map<string, number>();

	/** Read-modify-write of meta.json (none written while it is missing). */
	#patchMeta(id: string, patch: Partial<Meta>): Promise<void> {
		return this.#updateMeta(id, (m) => m && { ...m, ...patch });
	}

	/**
	 * Every meta.json write goes through here, one at a time per session, so
	 * a `result`'s doneAt and a spawn's pid never overwrite each other.
	 */
	#updateMeta(
		id: string,
		f: (now: Meta | undefined) => Meta | undefined | Promise<Meta | undefined>,
	): Promise<void> {
		const next = (this.#metaWrites.get(id) ?? Promise.resolve())
			.catch(() => {})
			.then(async () => {
				const m = await f(await this.#meta(id));
				if (m) await this.#writeMeta(m);
			});
		this.#metaWrites.set(id, next);
		void next
			.catch(() => {})
			.finally(() => {
				if (this.#metaWrites.get(id) === next) this.#metaWrites.delete(id);
			});
		return next;
	}
	#metaWrites = new Map<string, Promise<void>>();

	async #idsOn(ticket: number): Promise<string[]> {
		const ids = await readdir(this.#dir).catch(() => [] as string[]);
		const out: string[] = [];
		for (const id of ids.filter(isSessionId))
			if ((await this.#meta(id))?.ticket === ticket) out.push(id);
		return out;
	}

	async #meta(id: string): Promise<Meta | undefined> {
		try {
			return JSON.parse(
				await readFile(join(this.#dir, id, "meta.json"), "utf8"),
			);
		} catch {
			return undefined;
		}
	}

	/**
	 * Sessions a restart must wait for: those `working()`, and those still
	 * running background tasks (each will start a turn when it finishes).
	 */
	unfinished(): number {
		let n = this.#settingUp.size;
		for (const s of this.#live.values())
			if (s.busy || s.pending.size || s.activity.anyTasks) n++;
		return n;
	}

	/**
	 * FOX-177: the agent of a session this manager spawned a claude for
	 * (the events it sends come only from those); undefined: no agent
	 * recorded, i.e. the first one.
	 */
	agentOf(id: string): string | undefined {
		return this.#agents.get(id);
	}

	/** The same for any session, one from before a restart too. */
	async agentIn(id: string): Promise<string | undefined> {
		return (await this.#meta(id))?.agent;
	}

	/**
	 * FOX-177: the sessions of `agent` that are not archived (`orUnset`:
	 * also those with no agent recorded, from before agents).
	 */
	async sessionsOf(agent: string, orUnset: boolean): Promise<string[]> {
		const out: string[] = [];
		for (const s of await this.list()) {
			if (s.archived) continue;
			const a = (await this.#meta(s.sessionId))?.agent;
			if (a === agent || (orUnset && a === undefined)) out.push(s.sessionId);
		}
		return out;
	}

	/**
	 * Sessions working now (FOX-105: the Runner tab asks before a login):
	 * mid-turn, waiting on a question, or setting up.
	 */
	working(): number {
		let n = this.#settingUp.size;
		for (const s of this.#live.values()) if (s.busy || s.pending.size) n++;
		return n;
	}

	/** No claude starts from now on, but for what is already in progress. */
	refuseNew() {
		this.#closing = true;
	}

	/** Runs `open`, which may start a claude. Refused once closing. */
	async #opens<T>(open: () => Promise<T>): Promise<T> {
		if (this.#closing) throw new Error("the runner is stopping");
		const p = open();
		this.#opening.add(p);
		try {
			return await p;
		} finally {
			this.#opening.delete(p);
		}
	}

	/** Close stdin of every session: claude ends after the current turn. */
	async closeAll() {
		this.refuseNew();
		await Promise.allSettled(this.#opening);
		await Promise.all(this.#settingUp.values());
		const live = [...this.#live.values()];
		for (const s of live) {
			s.ending = true;
			s.child.stdin?.end();
		}
		await Promise.all(live.map((s) => s.exited));
	}
}

/**
 * Folds one `result`'s `total_cost_usd` into a session's running cost.
 * claude reports it cumulative for the session id, and `--resume` carries
 * it on, so the last value is the cost. A value lower than the one before
 * means a process started from zero; what came before is kept.
 */
const REFUSED_SUBTYPE = "model_refusal_no_fallback";

/**
 * A stdout line saying Claude's safeguards refused the turn with no model
 * left to retry on: the session is flagged and every later message of it
 * is refused too (seen 2026-12-11; `.claude/refs/claude-cli.md`).
 */
export function isRefusal(e: unknown): boolean {
	return isSystem(e, REFUSED_SUBTYPE);
}

/** The stdout line saying claude compacted the conversation (by itself or with /compact). */
const COMPACTED = "compact_boundary";

function isSystem(e: unknown, subtype: string): boolean {
	const x = e as { type?: unknown; subtype?: unknown } | null;
	return x?.type === "system" && x.subtype === subtype;
}

export function addCost(c: { total: number; last: number }, v: unknown) {
	if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return;
	c.total += v >= c.last ? v - c.last : v;
	c.last = v;
}

/** A session's turns so far (their message ids) and its largest context. */
export type TurnStats = { ids: Set<string>; peakContext: number };

/**
 * Folds one assistant event into a session's turn stats (FOX-114, decision
 * D1): a turn is one API response of the main line, i.e. a distinct
 * `message.id` with a `usage` (claude writes one event per content block,
 * all with the same id); a subagent's (`parent_tool_use_id` set) and
 * claude's own (model `<synthetic>`, as in `parseTranscript`) are not
 * counted. Its context is input + cache write + cache read.
 */
export function foldTurn(s: TurnStats, e: unknown) {
	const o = e as {
		parent_tool_use_id?: unknown;
		message?: {
			id?: unknown;
			model?: unknown;
			usage?: Record<string, unknown>;
		};
	};
	const u = o?.message?.usage;
	const id = o?.message?.id;
	if (!u || typeof id !== "string" || o.parent_tool_use_id) return;
	// claude's own messages (a usage limit, an API error) are no response.
	if (String(o.message?.model ?? "").startsWith("<")) return;
	s.ids.add(id);
	s.peakContext = Math.max(s.peakContext, responseContext(u));
}

/**
 * The context one API response was sent with: input + cache write + cache
 * read of its first request. A response that consulted the advisor tool
 * is several requests, and the usage claude writes to its transcript at
 * the end sums them in `iterations` (its stream-json assistant events
 * carry only the first request's, without `iterations`), so the sum would
 * count the context twice; the first `message` iteration is what
 * out.jsonl shows (`.claude/refs/claude-cli.md`).
 */
export function responseContext(u: Record<string, unknown>): number {
	const it = Array.isArray(u.iterations)
		? (u.iterations as Record<string, unknown>[]).find(
				(i) => i?.type === "message",
			)
		: undefined;
	const v = it ?? u;
	return (
		tokenCount(v.input_tokens) +
		tokenCount(v.cache_creation_input_tokens) +
		tokenCount(v.cache_read_input_tokens)
	);
}

/** A token count as claude reports it: a whole number ≥ 0, else 0. */
const tokenCount = (n: unknown) =>
	typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;

/**
 * A `result`'s `modelUsage` summed over its models: claude keeps it
 * cumulative for the session id like `total_cost_usd` (subagents
 * included). Undefined when the event has none, or names no model.
 */
export function modelTokens(v: unknown): Tokens | undefined {
	if (!v || typeof v !== "object") return undefined;
	const models = Object.values(v as Record<string, unknown>);
	// No model (an error result before any call): no reading, not a drop.
	if (!models.length) return undefined;
	const t = zeroTokens();
	for (const m of models) {
		if (!m || typeof m !== "object") continue;
		const u = m as Record<string, unknown>;
		t.input += tokenCount(u.inputTokens);
		t.cacheWrite += tokenCount(u.cacheCreationInputTokens);
		t.cacheRead += tokenCount(u.cacheReadInputTokens);
		t.output += tokenCount(u.outputTokens);
	}
	return t;
}

/**
 * Folds one `result`'s cumulative tokens into a session's running total,
 * like `addCost`: a count lower than the one before means a process that
 * started from zero, whose counts are added whole.
 */
export function foldTokens(
	c: { total: Tokens; last: Tokens },
	v: Tokens | undefined,
) {
	if (!v) return;
	const fresh = TOKEN_KEYS.some((k) => v[k] < c.last[k]);
	for (const k of TOKEN_KEYS) c.total[k] += fresh ? v[k] : v[k] - c.last[k];
	c.last = v;
}

const SUMMARY_MAX = 600;

/** A short, single-string view of a tool input for a manager's report. */
export function summarizeInput(
	toolName: string,
	input: Record<string, unknown>,
): string {
	let text: string;
	if (toolName === "AskUserQuestion" && Array.isArray(input.questions))
		text = input.questions
			.map((q) => String((q as { question?: unknown })?.question ?? ""))
			.join("\n");
	else if (typeof input.command === "string") text = input.command;
	else text = JSON.stringify(input);
	return text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX)}…` : text;
}

interface PendingReq {
	toolName: string;
	input: Record<string, unknown>;
	/** The line that asked, as the page gets it. */
	seq: number;
	event: unknown;
}

/**
 * Keep the set of open can_use_tool requests in step with claude's output.
 * Returns a request that just opened.
 */
function trackPending(
	pending: Live["pending"],
	seq: number,
	e: unknown,
): { id: string; req: PendingReq } | undefined {
	if (typeof e !== "object" || e === null) return;
	const o = e as Record<string, unknown>;
	const rid = typeof o.request_id === "string" ? o.request_id : undefined;
	if (!rid) return;
	const req = o.request as Record<string, unknown> | undefined;
	if (o.type === "control_request" && req?.subtype === "can_use_tool") {
		const r: PendingReq = {
			toolName: String(req.tool_name ?? ""),
			input:
				typeof req.input === "object" && req.input !== null
					? (req.input as Record<string, unknown>)
					: {},
			seq,
			event: e,
		};
		pending.set(rid, r);
		return { id: rid, req: r };
	}
	if (o.type === "control_cancel_request") pending.delete(rid);
}

const PUSH = /\bgit\b[^\n]*\bpush\b/;

/** What a session nobody watches is told instead of having its question shown. */
const NOT_ASKED = {
	manager:
		"Nobody watches this session: the owner reads only the ticket, so this question was not shown. Decide it yourself. A requirements reading goes in `ticket decision` (it stands unless overruled); a technical choice goes in a commit message. Only if it changes what the owner gets, or is risky, use `ticket decision --irreversible` or `ticket blocker` and stop.",
	worker:
		"Nobody watches worker sessions, so this question was not shown to anyone. Decide it yourself from your task and the spec, note the choice in your final message, and go on. If you really cannot go on, end your turn with the question in your final message: your manager reads it and answers.",
	weekly:
		"Nobody watches the weekly check, so this question was not shown to anyone. Decide it yourself and go on; list what the owner should still decide under Open questions in the draft. If the owner is writing to you in this chat, ask in plain text at the end of your turn instead.",
};

/**
 * The answer for a can_use_tool request in a session nobody watches (a
 * ticket's manager or worker, any manager's worker, the weekly check). The owner reads the
 * ticket, not sessions, so nothing may wait on them: permission prompts
 * (Claude Code's residual checks under bypass, e.g. heredoc scripts) are
 * allowed, except anything naming git push; questions are denied with what
 * to do instead.
 */
export function autoAnswer(
	req: Pick<PendingReq, "toolName" | "input">,
	role: keyof typeof NOT_ASKED,
): { decision: "allow" | "deny"; message?: string } {
	if (req.toolName === "AskUserQuestion")
		return {
			decision: "deny",
			message: NOT_ASKED[role],
		};
	const cmd = typeof req.input.command === "string" ? req.input.command : "";
	if (PUSH.test(cmd))
		return {
			decision: "deny",
			message: "git push is not allowed in Quick Brown Fox sessions.",
		};
	return { decision: "allow" };
}

/** True if `pid` is a live process whose argv names this session (not a reused pid). */
function claudeAlive(pid: number, id: string): boolean {
	try {
		return readFileSync(`/proc/${pid}/cmdline`, "latin1")
			.split("\0")
			.includes(id);
	} catch {
		return false;
	}
}

/**
 * Where a resumed session's output starts: end of file, and the seq of the
 * next line (non-blank lines so far, the rule history() and Tail use). A
 * half-written last line, from a claude that was killed mid-write, is closed
 * with a newline so the next output does not glue onto it.
 */
async function endOf(path: string): Promise<{ offset: number; seq: number }> {
	const fh = await open(path, "a+", 0o600);
	try {
		let { size } = await fh.stat();
		if (size > 0) {
			const last = Buffer.alloc(1);
			await fh.read(last, 0, 1, size - 1);
			if (last[0] !== 10) {
				await fh.write("\n");
				size++;
			}
		}
		let seq = 0;
		const rl = createInterface({
			input: createReadStream(path, { end: Math.max(size - 1, 0) }),
			crlfDelay: Number.POSITIVE_INFINITY,
		});
		if (size > 0) for await (const line of rl) if (line.trim()) seq++;
		rl.close();
		return { offset: size, seq };
	} finally {
		await fh.close();
	}
}

/** The last line of a stream-json file, parsed; read backwards in 64 KiB steps, up to 16 MiB. */
async function lastEvent(
	path: string,
): Promise<{ type?: unknown } | undefined> {
	const fh = await open(path, "r").catch(() => undefined);
	if (!fh) return;
	try {
		let pos = (await fh.stat()).size;
		let buf = Buffer.alloc(0);
		while (pos > 0 && buf.length < 16 * 1024 * 1024) {
			const len = Math.min(pos, 64 * 1024);
			pos -= len;
			const chunk = Buffer.alloc(len);
			await fh.read(chunk, 0, len, pos);
			buf = Buffer.concat([chunk, buf]);
			let end = buf.length;
			while (end > 0 && (buf[end - 1] === 10 || buf[end - 1] === 13)) end--;
			const nl = buf.lastIndexOf(10, end - 1);
			if (nl >= 0 || pos === 0)
				return JSON.parse(buf.subarray(nl + 1, end).toString("utf8"));
		}
	} catch {
		return undefined;
	} finally {
		await fh.close();
	}
}

async function hasSetup(wt: Worktree): Promise<boolean> {
	return Boolean(
		(await stat(join(wt.path, SETUP_SCRIPT)).catch(() => undefined))?.isFile(),
	);
}

function titleOf(prompt: string): string {
	const one = prompt.replace(/\s+/g, " ").trim();
	return one.length > 80 ? `${one.slice(0, 79)}…` : one;
}

/** An oversized line that is big only for its images, cut to fit (event-images.ts). */
function withImages(bytes: Buffer, maxLine: number): unknown | undefined {
	// A cheap pre-filter: claude writes compact JSON.
	if (bytes.length > MAX_IMAGE_LINE || !bytes.includes('"type":"image"'))
		return undefined;
	try {
		return fitImages(JSON.parse(bytes.toString("utf8")), maxLine);
	} catch {
		return undefined;
	}
}
/** Larger lines are not even parsed (it blocks the event loop). */
const MAX_IMAGE_LINE = 16 * 1024 * 1024;

/**
 * Lines that say how the page shows the next message or result (its view.ts):
 * the compact boundary before its summary, and the interrupt marker. A history
 * page never begins between the two. Text that only mentions them moves the
 * page's start by a line, which does no harm.
 */
const HOLDS_NEXT = /"compact_boundary"|\[Request interrupted by user/;
const MESSAGE_LINE = /"type":\s*"(?:user|assistant|result)"/;

/** One non-blank stdout line → event. Oversized lines become a small marker. */
function toEvent(bytes: Buffer, maxLine: number): unknown {
	if (bytes.length > maxLine) {
		const fit = withImages(bytes, maxLine);
		if (fit !== undefined) return fit;
		const head = bytes.subarray(0, 200).toString("utf8");
		const originalType = /"type"\s*:\s*"([^"]+)"/.exec(head)?.[1] ?? "unknown";
		return { type: "truncated", originalType, bytes: bytes.length };
	}
	const line = bytes.toString("utf8");
	try {
		return JSON.parse(line);
	} catch {
		return { type: "raw", line };
	}
}

/** Follows a growing JSONL file and calls back once per complete line. */
class Tail {
	readonly #path: string;
	readonly #onLine: (seq: number, line: Buffer) => void;
	#offset = 0;
	#seq = 0;
	/** Bytes after the last newline; kept as bytes so a split UTF-8 char survives. */
	#rest = Buffer.alloc(0);
	#timer: NodeJS.Timeout;
	#reading = Promise.resolve();

	constructor(
		path: string,
		at: { offset: number; seq: number },
		onLine: (seq: number, line: Buffer) => void,
	) {
		this.#path = path;
		this.#offset = at.offset;
		this.#seq = at.seq;
		this.#onLine = onLine;
		this.#timer = setInterval(() => this.#kick(), 100);
	}

	#kick() {
		this.#reading = this.#reading.then(() => this.#read()).catch(() => {});
	}

	async #read() {
		const fh = await open(this.#path, "r");
		try {
			const { size } = await fh.stat();
			if (size <= this.#offset) return;
			const chunk = Buffer.alloc(size - this.#offset);
			const { bytesRead } = await fh.read(chunk, 0, chunk.length, this.#offset);
			this.#offset += bytesRead;
			let buf = Buffer.concat([this.#rest, chunk.subarray(0, bytesRead)]);
			for (let nl = buf.indexOf(10); nl !== -1; nl = buf.indexOf(10)) {
				this.#emit(buf.subarray(0, nl));
				buf = buf.subarray(nl + 1);
			}
			this.#rest = Buffer.from(buf);
		} finally {
			await fh.close();
		}
	}

	/** Same rule as history(): blank lines take no seq. */
	#emit(bytes: Buffer) {
		if (bytes.toString("utf8").trim())
			this.#onLine(this.#seq++, Buffer.from(bytes));
	}

	async stop() {
		clearInterval(this.#timer);
		this.#kick();
		await this.#reading;
		this.#emit(this.#rest);
		this.#rest = Buffer.alloc(0);
	}
}
