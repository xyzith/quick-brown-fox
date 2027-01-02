import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import type { DeviceList } from "@fox/shared";
import {
	type AgentAdd,
	type AgentDelete,
	type AgentLabel,
	type AutoStartSet,
	type CommandBodies,
	type CommandType,
	type DependencyInfo,
	type HubToRunnerFrame,
	type ImageAttachment,
	outgoingText,
	type PairingCommand,
	type Pong,
	PROTOCOL_VERSION,
	parseCommandBody,
	RERUN_MS,
	type Repo,
	type RepoGalleryRead,
	type RepoInit,
	type RepoLore,
	type RepoRead,
	type RetentionSet,
	type RunnerBodies,
	type RunnerEnv,
	type RunnerId,
	type RunnerInstall,
	type RunnerLogin,
	type RunnerType,
	type RunnerUpdate,
	repoAtDir,
	repoOfLegacyPath,
	runnerKeyCode,
	type SessionAllowTickets,
	type SessionAnswer,
	type SessionArchive,
	type SessionClose,
	type SessionCommandsRequest,
	type SessionCreate,
	type SessionHistoryRequest,
	type SessionInfo,
	type SessionInspectRequest,
	type SessionInterrupt,
	type SessionMark,
	type SessionSend,
	type SessionWithdraw,
	type SessionWithdrawn,
	type SigningKey,
	sendProblem,
	signEnvelope,
	signRunnerAuth,
	type Ticket,
	type TicketAccept,
	type TicketEvent,
	type TicketRef,
	thresholdShares,
	ticketRef,
	Verifier,
} from "@fox/shared";
import { readAgents } from "./agents.ts";
import { fillClaudeConfig, shareConfig } from "./claude-config.ts";
import { ClaudeUpdater } from "./claude-update.ts";
import { SlashCommands } from "./commands.ts";
import type { DailyCloud } from "./daily-cloud.ts";
import { followHub, headOf } from "./follow.ts";
import { findGrok } from "./grok/agent.ts";
import { HubClient } from "./hub-client.ts";
import { ALLOW_TICKETS_TEXT } from "./manager.ts";
import { migrateRunner, type RunnerMigration } from "./migrate.ts";
import { RUNNER_MIGRATIONS } from "./migrations.ts";
import { answers, controlSocket, envDir, type RunnerPaths } from "./paths.ts";
import { QuotaLog } from "./quota-log.ts";
import { Accepts } from "./runner/accepts.ts";
import { AgentLogins } from "./runner/agent-logins.ts";
import { HUB_WAIT_MS, HubAway, RESTARTING } from "./runner/common.ts";
import { Control } from "./runner/control.ts";
import { Deploys } from "./runner/deploys.ts";
import { ErrorStops } from "./runner/error-stops.ts";
import { Leftovers } from "./runner/leftovers.ts";
import { QuotaWatch } from "./runner/quota-watch.ts";
import { Repos } from "./runner/repos.ts";
import { SessionClosings } from "./runner/session-closings.ts";
import { Shutdown } from "./runner/shutdown.ts";
import { TestJobs } from "./runner/test-jobs.ts";
import { TicketCli } from "./runner/ticket-cli.ts";
import { TicketStarts } from "./runner/ticket-starts.ts";
import { Update } from "./runner/update.ts";
import { UsageReports } from "./runner/usage-reports.ts";
import { WeeklyChecks } from "./runner/weekly-checks.ts";
import { WorkerOps } from "./runner/worker-ops.ts";
import { Sandbox } from "./sandbox.ts";
import { createFor } from "./self-check.ts";
import { type ClaudeCommand, isRefusal, SessionManager } from "./sessions.ts";
import {
	DeviceStore,
	ensurePrivateDir,
	IdSetFile,
	loadOrCreateRunnerKey,
	SettingsStore,
	UsedAuths,
} from "./store.ts";

export interface RunnerOptions {
	paths: RunnerPaths;
	hubUrl: string;
	hubHeaders: () => Record<string, string> | Promise<Record<string, string>>;
	claude: ClaudeCommand;
	log?: (msg: string) => void;
	/**
	 * Called once a requested restart (RESTART_FILE in the state dir, left
	 * by a deploy) found no session mid-turn and the runner stopped; `serve`
	 * exits non-zero so systemd starts the new code. Without it the file is
	 * left alone.
	 */
	onRestart?: () => void;
	/** How often to look for RESTART_FILE (default 15s). */
	restartCheckMs?: number;
	/**
	 * The checkout this runner's code runs from (FOX-68): its HEAD at start
	 * (the code this process runs) is reported in hello, and
	 * with onRestart set, a hub that runs another commit has the runner move
	 * this checkout there (followHub) and restart, once idle. `serve` sets
	 * it; tests point it at a temp clone (never at the code they run).
	 */
	app?: { dir: string };
	/** See HubClientOptions.replacedDelayMs. */
	replacedDelayMs?: number;
	/** The repo list (from the repo list file; default empty); tests use temp dirs. */
	repos?: readonly Repo[];
	/** The user's home dir (default the user's): `~/.claude` is under it. */
	home?: string;
	/**
	 * The dir the repo list's relative paths (and a page's relative session
	 * cwd) are under (FOX-107, `serve`: RUNNER_REPO_ROOT; default `home`):
	 * a second runner on one machine keeps its own clones there.
	 */
	repoRoot?: string;
	/**
	 * Name hint sent in hello (`serve`: RUNNER_NAME), prefilled in /admin's
	 * 核准 (default: the host name). The owner's approval names the runner.
	 */
	name?: string;
	/** How often the self-check re-runs between starts (default 5 min). */
	selfCheckIntervalMs?: number;
	/** Slash command probe timeout (default 20s). */
	slashProbeTimeoutMs?: number;
	/**
	 * How often due resumes and the quota gate are looked at again
	 * (default RERUN_MS, FOX-81); tests shorten it.
	 */
	quotaRerunMs?: number;
	/** Quota probe after this long without a rate_limit_event, a Grok agent's always (default 10 min). */
	quotaProbeIdleMs?: number;
	/** Quota probe timeout (default 60s). */
	quotaProbeTimeoutMs?: number;
	/**
	 * How often archived sessions past the retention are cleaned up after
	 * the one at start (FOX-108; default 24h); tests shorten it.
	 */
	cleanupIntervalMs?: number;
	/** How often `claude update` runs after the one at start (FOX-223; default 24h); tests shorten it. */
	claudeUpdateIntervalMs?: number;
	/** A `claude update` still running after this long is killed (FOX-223; default 5 min). */
	claudeUpdateTimeoutMs?: number;
	/** The clock of the weekly check's own once-a-week limit (FOX-261; tests move it). Default Date.now. */
	now?: () => number;
	/** The one-time migrations run at start (FOX-76; default RUNNER_MIGRATIONS). */
	migrations?: readonly RunnerMigration[];
	/**
	 * This runner's own claude config dir (FOX-107, `serve`: CLAUDE_CONFIG_DIR
	 * in its env file): every claude it runs (sessions, probes, `claude auth
	 * …`) gets it as CLAUDE_CONFIG_DIR, and each start copies the shared
	 * config of `<home>/.claude` into it (shareConfig). Unset: claude's
	 * env is left alone and the login is read from CLAUDE_CONFIG_DIR, else
	 * `<home>/.claude`.
	 */
	claudeConfigDir?: string;
	/** The Grok CLI its Grok agents run (FOX-175; default: see findGrok). */
	grok?: string;
	/** A web login (`claude auth login`, `grok login`) is killed after this long (default 10 min). */
	loginTimeoutMs?: number;
	/** A ticket session's `ticket test` is killed after this long (default `TICKET_TEST_TIMEOUT_MS`, 28 min; tests shorten it). */
	ticketTestTimeoutMs?: number;
	/** Each suite of the daily full test is killed after this long (default `DAILY_TEST_TIMEOUT_MS`, 60 min; tests shorten it). */
	dailyTestTimeoutMs?: number;
	/** The Claude cloud task that runs the daily test and ticket e2e the hub marks `cloud` (FOX-278, FOX-322). */
	dailyCloud?: DailyCloud;
	/** From the cloud task's start to its result (default `DAILY_CLOUD_TIMEOUT_MS`, 120 min; tests shorten it). */
	dailyCloudTimeoutMs?: number;
	/** How often the cloud's result branch is looked for (default 30s; tests shorten it). */
	dailyCloudPollMs?: number;
	/** How long `ticket test` / `ticket test wait` waits for its job's result before it prints the job id (default `TEST_WAIT_MS`, 25 min; FOX-122). */
	testWaitMs?: number;
	/** How long the runner a repo names in Deploy on may be away before it counts as offline (default `DEPLOY_AWAY_MS`, 45s; FOX-347). */
	deployAwayMs?: number;
	/** How often the runner looks whether a session that ended its turn for a test job can be woken (default `RERUN_MS`; FOX-161). */
	testWakeMs?: number;
	/** How long after an automatic message whose claude did not start it is sent once more (FOX-370; default 1 min). */
	startRetryMs?: number;
	/** This boot's id (FOX-262; default the kernel's), tests: another boot. */
	bootId?: string;
}

type SignedWork = Extract<
	HubToRunnerFrame,
	{
		t: "start" | "daily" | "weekly" | "test.job" | "deploy.job" | "grant.check";
	}
>;

/** Commands that start work, held off while the runner moves its code. */
const NEW_WORK: ReadonlySet<string> = new Set([
	"session.create",
	"session.send",
	"session.answer",
	"session.allowTickets",
	"ticket.accept",
	"repo.init",
	"runner.update",
]);

/** In the state dir: "restart when idle" (a deploy touches it). */
export const RESTART_FILE = "restart-wanted";

/** After a failed follow of the hub's commit, the next try (FOX-68). */
const FOLLOW_RETRY_MS = 10 * 60_000;

/**
 * A runner (any machine; the hub names it). Dials the hub, accepts only commands signed by a paired
 * device, and runs claude sessions. Pairing happens only while a local
 * `fox-runner pair` is attached to the control socket.
 */
export class Runner {
	// Its parts by responsibility (runner/src/runner/): each keeps its own state
	// and reaches the shared state and the other parts through this runner.
	readonly agents = new AgentLogins(this);
	readonly quotaWatch = new QuotaWatch(this);
	readonly errorStops = new ErrorStops(this);
	readonly leftovers = new Leftovers(this);
	readonly repos = new Repos(this);
	readonly starts = new TicketStarts(this);
	readonly accepts = new Accepts(this);
	readonly deploys = new Deploys(this);
	readonly testJobs = new TestJobs(this);
	readonly reports = new UsageReports(this);
	readonly closings = new SessionClosings(this);
	readonly shutdown = new Shutdown(this);
	readonly update = new Update(this);
	readonly control = new Control(this);
	readonly ticketCli = new TicketCli(this);
	readonly workers = new WorkerOps(this);
	readonly weekly = new WeeklyChecks(this);

	readonly o: RunnerOptions;
	readonly log: (msg: string) => void;
	key!: SigningKey;
	devices!: DeviceStore;
	#verifier!: Verifier;
	sessions!: SessionManager;
	/** What ticket sessions, the weekly check and `.fox/` scripts run in (FOX-316). */
	sandbox!: Sandbox;
	/** Puts back the shared entries of its own claude config dir. */
	#guard?: () => void;
	hub!: HubClient;
	settings!: SettingsStore;
	used!: UsedAuths;
	#testWakeTimer?: NodeJS.Timeout;
	/** Looks at due resumes and the quota gate every quotaRerunMs (FOX-81). */
	#quotaTimer?: NodeJS.Timeout;
	/** Cleans up expired archived sessions every cleanupIntervalMs (FOX-108). */
	#cleanupTimer?: NodeJS.Timeout;
	/** Keeps the claude CLI up to date (FOX-223). */
	#updater?: ClaudeUpdater;
	/** The cleanup running now (one at a time). */
	#cleaning: Promise<void> = Promise.resolve();
	stopped = false;
	#envTimer?: NodeJS.Timeout;
	/** Sessions working now (#workingNow), as last reported. */
	working = 0;
	/** This key's pairing code at the hub (runnerKeyCode). */
	#code = "";
	/** The hub's answer to our signed challenge; kept after a disconnect until the next open (hubState is not). */
	hubSaid?: "paired" | "pending";

	constructor(o: RunnerOptions) {
		this.o = o;
		this.log = o.log ?? ((m) => console.log(m));
	}

	get kid(): string {
		return this.key.kid;
	}
	/** Pairing code the hub's /admin shows for this runner's key. */
	get code(): string {
		return this.#code;
	}
	/** What the hub said after our challenge (undefined until then / while disconnected). */
	get hubState(): "paired" | "pending" | undefined {
		return this.hub?.connected ? this.hubSaid : undefined;
	}
	get pub(): string {
		return this.key.pub;
	}
	/**
	 * The runner id the hub paired this runner as (FOX-106: its pairing
	 * record's; ranOn, grants and new sessions name it). Undefined until
	 * the hub said so on a connection.
	 */
	get id(): RunnerId | undefined {
		return this.#runnerId;
	}
	get home(): string {
		return this.o.home ?? homedir();
	}
	/** The claude this runner runs: with its own config dir, if it has one (FOX-107). */
	get claude(): ClaudeCommand {
		const dir = this.o.claudeConfigDir;
		return dir === undefined
			? this.o.claude
			: {
					...this.o.claude,
					env: { ...this.o.claude.env, CLAUDE_CONFIG_DIR: dir },
					guard: this.#guard,
				};
	}
	/** The last self-check. */
	get env(): RunnerEnv | undefined {
		return this.agents.env;
	}
	/** Slash command probes spawned so far (tests). */
	get slashProbes(): number {
		return this.#slash.spawned;
	}
	get hubConnected(): boolean {
		return this.hub.connected;
	}

	async start() {
		const { paths } = this.o;
		await ensurePrivateDir(paths.stateDir);
		this.sandbox = new Sandbox({
			home: this.home,
			...paths,
			ownClaudeDir: this.install.claudeConfigDir,
		});
		await ensurePrivateDir(this.sandbox.socketDir);
		// One runner per state dir: a second one would take the control
		// socket from the first, adopt its sessions and fight it for the hub.
		if (await answers(controlSocket(paths)))
			throw new Error(
				`another runner is running on ${paths.stateDir} (its control socket answers); stop it first (systemctl --user stop fox-runner)`,
			);
		// Before anything reads the state and config they may change (FOX-76).
		this.migrationFailed = await migrateRunner(
			this.o.migrations ?? RUNNER_MIGRATIONS,
			{
				paths,
				home: this.home,
				log: this.log,
			},
		);
		this.#migrationPaused = this.migrationFailed !== undefined;
		// Its own claude config dir shares the owner's setup (FOX-107).
		const own = this.o.claudeConfigDir;
		const shared = join(this.home, ".claude");
		fillClaudeConfig(shared);
		if (own !== undefined && resolve(own) !== resolve(shared))
			this.#guard = await shareConfig(
				own,
				shared,
				this.log,
				join(paths.stateDir, "claude-copies.json"),
			);
		this.key = await loadOrCreateRunnerKey(paths.configDir);
		this.#code = await runnerKeyCode(this.key.pub);
		this.devices = await DeviceStore.open(paths.configDir);
		this.settings = await SettingsStore.open(paths.stateDir);
		this.used = await UsedAuths.open(paths.stateDir);
		this.closings.closedPlanners = await IdSetFile.open(
			paths.stateDir,
			"closed-planners.json",
		);
		this.closings.closeLater = await IdSetFile.open(
			paths.stateDir,
			"close-when-idle.json",
		);
		this.testJobs.testWaits = await IdSetFile.open(
			paths.stateDir,
			"test-waits.json",
		);
		await this.weekly.open(paths.stateDir);
		this.quotaWatch.quotaLog = new QuotaLog(paths.stateDir);
		this.agents.grok = this.o.grok ?? (await findGrok(this.home));
		for (const r of await readAgents(paths.stateDir))
			this.agents.list.push(await this.agents.openAgent(r));
		const notBefore = Date.now();
		this.#verifier = new Verifier({
			lookup: this.keyOf,
			notBefore,
		});
		this.#slash = new SlashCommands(this.claude, paths.stateDir, {
			timeoutMs: this.o.slashProbeTimeoutMs,
			log: this.log,
		});
		this.sessions = new SessionManager(
			paths.stateDir,
			(agent) => this.agents.get(agent)?.claude ?? this.claude,
			{
				spawned: (sessionId, cost) =>
					this.quotaWatch.onSpawned(sessionId, cost),
				event: (sessionId, seq, event) => {
					this.quotaWatch.onQuotaEvent(sessionId, event);
					this.quotaWatch.onSpendEvent(sessionId, event);
					if (isRefusal(event)) void this.starts.onRefused(sessionId);
					this.#slash.observe(event);
					void this.broadcast("session.event", { sessionId, seq, event });
					if ((event as { type?: unknown } | null)?.type === "result") {
						void this.reports.sessionCost(sessionId);
						void this.weekly.turnEnded(sessionId, event);
						// FOX-173: a ticket waiting for tests needs no claude until woken.
						if (this.testJobs.testWaits.ids.includes(sessionId))
							void this.closings.closeIdle(sessionId);
						if (this.closings.planned.has(sessionId))
							void this.closings.closePlanned(sessionId);
					}
				},
				exit: (sessionId, code, signal, cut) => {
					this.quotaWatch.onQuotaExit(
						sessionId,
						cut
							? `Claude exited in the middle of a turn (${signal ?? `exit code ${code}`})`
							: undefined,
					);
					this.closings.planned.delete(sessionId);
					void this.weekly.exited(sessionId);
					void this.broadcast("session.exit", { sessionId, code, signal });
					void this.tellSession(sessionId);
					this.workingChanged();
				},
				goesOn: () => this.errorStops.publish(),
				notSent: (sessionId, text, reason) =>
					this.errorStops.notSent(sessionId, text, reason),
				notOpened: (sessionId, reason, again) =>
					this.errorStops.notOpened(sessionId, reason, again),
				state: (sessionId) => {
					void this.tellSession(sessionId);
					this.workingChanged();
				},
			},
			{
				log: this.log,
				squashes: (dir) => this.accepts.squashes(this.repos.repoName(dir)),
				sandbox: this.sandbox,
			},
		);
		if (this.o.app) this.#appCommit = await headOf(this.o.app.dir);
		await this.agents.selfCheck();
		const every = this.o.selfCheckIntervalMs ?? 5 * 60_000;
		this.#envTimer = setInterval(() => this.agents.timedSelfCheck(), every);
		this.#envTimer.unref();
		if (this.o.onRestart) {
			this.#restartTimer = setInterval(
				() => void this.maybeRestart(),
				this.o.restartCheckMs ?? 15_000,
			);
			this.#restartTimer.unref();
		}
		// Before the cut-off ones: a claude that ends in between is in both, not in neither.
		await this.leftovers.open();
		this.workingChanged();
		for (const [id, agent] of await this.sessions.cutOffTicketSessions())
			this.quotaWatch.cutOff.set(id, { agent });
		await this.shutdown.open();
		await this.update.open();
		await this.control.listenControl(notBefore);
		this.hub = new HubClient({
			url: this.o.hubUrl,
			headers: this.o.hubHeaders,
			log: this.log,
			replacedDelayMs: this.o.replacedDelayMs,
			onOpen: () => {
				this.hubSaid = undefined;
				this.hub.send({
					t: "hello",
					runnerPub: this.key.pub,
					protocol: PROTOCOL_VERSION,
					name: this.o.name ?? hostname(),
					...(this.#appCommit && { commit: this.#appCommit }),
				});
			},
			onFrame: (f) => void this.#onFrame(f),
		});
		this.hub.start();
		for (const a of this.agents.list) this.agents.startProbe(a);
		// Resumes due while the runner was down run now; the rest at the
		// first periodic look after they are due (up to quotaRerunMs late).
		this.quotaWatch.look();
		this.#quotaTimer = setInterval(
			() => this.quotaWatch.look(),
			this.o.quotaRerunMs ?? RERUN_MS,
		);
		for (const id of this.closings.closeLater.ids)
			void this.closings.interruptAndClose(id);
		this.#testWakeTimer = setInterval(
			() => void this.testJobs.wakeTestWaits(),
			this.o.testWakeMs ?? RERUN_MS,
		);
		// FOX-108: once now, then every cleanupIntervalMs.
		void this.#cleanup();
		this.#cleanupTimer = setInterval(
			() => void this.#cleanup(),
			this.o.cleanupIntervalMs ?? 24 * 60 * 60_000,
		);
		this.#cleanupTimer.unref();
		this.#updater = new ClaudeUpdater(this.claude, {
			cwd: this.o.paths.stateDir,
			intervalMs: this.o.claudeUpdateIntervalMs,
			timeoutMs: this.o.claudeUpdateTimeoutMs,
			onVersion: () => this.statusChanged(),
			log: this.log,
		});
		this.#updater.start();
		this.log(
			`runner ${this.key.kid} up, ${this.devices.list.length} paired device(s), hub pairing code ${this.#code}`,
		);
	}

	#slash!: SlashCommands;
	#restartTimer?: ReturnType<typeof setInterval>;
	restarting = false;
	/** The commit this process's code is from (app option), read at start. */
	#appCommit?: string;
	/** The commit the hub runs, as it said on this connection. */
	#hubCommit?: string;
	/** The runner id the hub paired this runner as (it sets ranOn by it). */
	#runnerId?: RunnerId;
	/** A hub commit following failed for, when and why: tried again after FOLLOW_RETRY_MS. */
	#followFailed?: { target: string; at: number; reason: string };
	/** `busy` of the update in the last status; undefined: no update then. */
	#updateSent?: number;

	/** The hub's commit, while it is not this process's and it can follow it. */
	get behind(): string | undefined {
		const target = this.#hubCommit;
		const follows = this.o.app && this.o.onRestart && this.#appCommit;
		return follows && target !== this.#appCommit ? target : undefined;
	}

	/** The hub runs other code than this process and following it is due. */
	#followDue(): string | undefined {
		const target = this.behind;
		const f = this.#followFailed;
		if (f && f.target === target && Date.now() - f.at < FOLLOW_RETRY_MS) return;
		return target;
	}

	/** Forgets a failed follow: due at the next idle moment, not in FOLLOW_RETRY_MS. */
	followNow() {
		this.#followFailed = undefined;
	}

	/** With the claudes from before a restart; an update does not wait for those. */
	#workingNow(): number {
		return this.sessions.working() + this.leftovers.size;
	}

	/** `sessions` at work, and the other work a stop of this runner would cut off. */
	#busyWork(sessions: number): number {
		return (
			sessions +
			(this.starts.starting ? 1 : 0) +
			this.accepts.accepting.size +
			this.testJobs.dailyQueued.size +
			this.testJobs.running.size +
			this.deploys.running
		);
	}

	/** Everything a restart waits for. */
	#restartBusy(): number {
		return this.#busyWork(this.sessions.unfinished()) + this.accepts.checking;
	}

	/** The update for the card (FOX-416); undefined: at the hub's version. */
	#updateStatus(): RunnerUpdate | undefined {
		const target = this.behind;
		if (!target) return;
		const f = this.#followFailed;
		return {
			busy: this.#restartBusy(),
			...(this.update.pausing && { pausing: true as const }),
			...(f?.target === target && { failed: f.reason }),
		};
	}

	/** Asked to stop work, for a shutdown or an update: nothing is resumed or begun by itself. */
	get holding(): boolean {
		return this.shutdown.preparing || this.update.pausing;
	}

	/** The pause for an update is over without one: everything goes on here. */
	async #endUpdate() {
		await this.update.end();
		this.sendStatus();
		if (this.quotaWatch.cutOff.size) this.quotaWatch.look();
	}

	/**
	 * A deploy asked for a restart, or the hub runs another commit than this
	 * process (FOX-68: the checkout follows it first, see followHub): do it
	 * only between turns (stopping closes every session's stdin, which would
	 * end a manager's ticket run mid-way), and not during a start, a 驗收 or
	 * merge checks. Idle sessions resume on their next message as after any
	 * restart.
	 */
	async maybeRestart() {
		const file = join(this.o.paths.stateDir, RESTART_FILE);
		// Without onRestart nobody would start the new code: never stop.
		if (this.restarting || !this.o.onRestart) return;
		this.workingChanged();
		const wanted = existsSync(file);
		const target = this.#followDue();
		if (!wanted && !target) return;
		const busy = () => this.#restartBusy() > 0;
		if (busy()) return;
		this.restarting = true;
		// The hub runs newer code (FOX-68): this checkout goes there first,
		// only between turns, as the restart itself.
		if (target && this.o.app) {
			const r = await followHub(this.o.app.dir, target);
			if (r.ok) {
				this.followNow();
				this.log(`following the hub: ${r.note}`);
			} else {
				this.#followFailed = { target, at: Date.now(), reason: r.reason };
				this.log(`not following the hub's ${target.slice(0, 8)}: ${r.reason}`);
			}
			// A turn may have begun meanwhile: next round (the move is done).
			if ((!r.ok && !wanted) || busy()) {
				this.restarting = false;
				if (!r.ok) await this.#endUpdate();
				return;
			}
		}
		await rm(file, { force: true });
		this.log(
			wanted
				? "restart requested by a deploy; no turn in flight, restarting"
				: "restarting into the hub's version; no turn in flight",
		);
		await this.stop();
		this.o.onRestart?.();
	}

	async stop() {
		this.stopped = true;
		// A start in progress makes its session first (≤30s, then go on).
		await Promise.race([
			this.starts.startIdle,
			new Promise((r) => setTimeout(r, 30_000).unref()),
		]);
		this.sessions?.refuseNew();
		clearInterval(this.#restartTimer);
		clearInterval(this.#quotaTimer);
		clearInterval(this.#cleanupTimer);
		clearInterval(this.#testWakeTimer);
		this.leftovers.stop();
		for (const a of this.agents.list) {
			a.probe?.stop();
			a.watch?.close();
			a.flow?.cancel();
		}
		await this.#updater?.stop();
		clearInterval(this.#envTimer);
		// A self-check in flight (claude auth status, git) ends first (≤20s):
		// nothing of this runner keeps running once stop() returns.
		await Promise.race([
			this.agents.checks,
			new Promise((r) => setTimeout(r, 20_000).unref()),
		]);
		this.hub?.stop();
		this.control.close();
		await this.sessions?.closeAll();
	}

	#ticketCalls = new Map<
		string,
		{ resolve: (v: unknown) => void; reject: (e: Error) => void }
	>();

	/** A ticket op on the hub, on behalf of a session (no ticket: draft.create). */
	ticketCall(
		ticket: number | undefined,
		session: string,
		op: string,
		args: Record<string, unknown>,
		timeoutMs = 15_000,
	): Promise<unknown> {
		if (!this.hub.connected)
			return Promise.reject(new HubAway("hub not connected; try again"));
		const rid = crypto.randomUUID();
		return new Promise((resolve, reject) => {
			const t = setTimeout(() => {
				this.#ticketCalls.delete(rid);
				reject(new HubAway("hub did not answer the ticket op"));
			}, timeoutMs);
			this.#ticketCalls.set(rid, {
				resolve: (v) => {
					clearTimeout(t);
					resolve(v);
				},
				reject: (e) => {
					clearTimeout(t);
					reject(e);
				},
			});
			this.hub.send({
				t: "ticket",
				rid,
				...(ticket !== undefined && { ticket }),
				session,
				op,
				args,
			});
		});
	}

	/**
	 * settings.json's auto-start (default on), on every runner; paused for
	 * this start while a migration failed (FOX-76), until the owner turns it
	 * on again.
	 */
	get autoStart(): boolean {
		return this.settings.value.autoStart && !this.#migrationPaused;
	}
	/** The migration that failed at this start (shown in the 工單 tab). */
	migrationFailed?: string;
	#migrationPaused = false;

	sendStatus() {
		this.quotaWatch.markSent();
		this.agents.markSent();
		const update = this.#updateStatus();
		this.#updateSent = update?.busy;
		const first = this.agents.get();
		// Pressed order is queue order: an earlier one of its repo is before it.
		const accepts = [...this.accepts.accepting];
		const queued = accepts.filter(
			([, a], i) =>
				a.repo && accepts.slice(0, i).some(([, b]) => b.repo === a.repo),
		);
		this.hub.send({
			t: "status",
			autoStart: this.autoStart,
			// The first agent's, as runners sent before agents (FOX-177).
			quota: first?.quota.report() ?? { ok: true },
			agents: this.agents.list.map((a) => ({
				id: a.id,
				kind: a.kind,
				claude: this.agents.claudeOf(a),
				quota: a.quota.report(),
				spent: this.quotaWatch.spent.get(a.id)?.value ?? 0,
				...(a.problem && { problem: a.problem }),
				...(a.label && { label: a.label }),
			})),
			...(this.agents.env && { env: this.agents.env }),
			...(this.accepts.accepting.size > 0 && {
				accepting: [...this.accepts.accepting.keys()],
			}),
			...(queued.length > 0 && {
				acceptQueued: queued.map(([id]) => id),
			}),
			...(this.o.dailyCloud && { dailyCloud: true as const }),
			...(this.shutdown.preparing && {
				shutdown: { busy: this.#busyWork(this.#workingNow()) },
			}),
			...(update && { update }),
			claude: this.agents.claudeOf(first),
			install: this.install,
			...(this.#updater?.version && { claudeVersion: this.#updater.version }),
			retentionDays: this.settings.value.retentionDays,
		});
	}

	/**
	 * Deletes the archived sessions past this runner's retention (FOX-108,
	 * SessionManager.removeExpired), one cleanup at a time; logs what went
	 * and tells open pages.
	 */
	#cleanup(): Promise<void> {
		const run = async () => {
			if (this.stopped) return;
			const days = this.settings.value.retentionDays;
			const gone = await this.sessions.removeExpired(days);
			if (!gone.sessions.length) return;
			this.log(
				`cleanup (archived over ${days} days): deleted sessions ${gone.sessions.join(", ")}` +
					(gone.worktrees.length
						? `; removed worktrees ${gone.worktrees.join(", ")}`
						: ""),
			);
			for (const sessionId of gone.sessions) await this.tellSession(sessionId);
		};
		this.#cleaning = this.#cleaning
			.then(run)
			.catch((e: Error) => this.log(`cleanup failed: ${e.message}`));
		return this.#cleaning;
	}

	/** Tell the hub, if connected. */
	statusChanged() {
		if (this.hub && !this.stopped) this.sendStatus();
	}

	/** What a shutdown or an update waits for changed; no status is sent for it otherwise. */
	busyChanged() {
		if (this.shutdown.preparing || this.behind) this.statusChanged();
	}

	/**
	 * Report a change in how many sessions work (the card's login asks first,
	 * FOX-105), or in what the update waits for.
	 */
	workingChanged() {
		const n = this.#workingNow();
		if (n === this.working && this.#updateStatus()?.busy === this.#updateSent)
			return;
		this.working = n;
		this.statusChanged();
	}

	/** Its claude config dir and repo root, as the card shows them (FOX-107). */
	get install(): RunnerInstall {
		const dir = this.o.claudeConfigDir;
		return {
			claudeConfigDir:
				dir ??
				envDir(process.env, "CLAUDE_CONFIG_DIR", this.home) ??
				join(this.home, ".claude"),
			repoRoot: this.repos.root,
			...(dir === undefined && { claudeConfigDefault: true }),
			...(this.o.repoRoot === undefined && { repoRootDefault: true }),
		};
	}

	/** The first agent's quota as the gate sees it now, and pending resumes (tests). */
	get quota() {
		const q = this.agents.get()?.quota;
		return { gate: q?.gate() ?? { ok: true }, resumes: q?.resumes ?? [] };
	}

	/** One of the devices just taken may have signed the repo settings. */
	devicesTaken(adopted: readonly DeviceList[]) {
		for (const { body } of adopted)
			this.log(
				`device list v${body.version}: ${body.devices.map((d) => d.name).join(", ")}`,
			);
		void this.deploys.noteSettings();
	}

	/** A paired device's key by kid, for checking start grants. */
	keyOf = (kid: string) => this.devices.key(kid);

	/**
	 * `f` (hub calls) once this runner is let in at the hub, again while the
	 * hub is away, until `until` or the runner stops. The hub's own answer,
	 * a refusal too, is final. An open socket is not enough: the hub refuses
	 * every op until it has checked the runner's key.
	 */
	async whenHub<T>(
		f: () => Promise<T>,
		until = Date.now() + HUB_WAIT_MS,
	): Promise<T> {
		for (;;) {
			try {
				if (this.hubState !== "paired")
					throw new HubAway("hub not connected; try again");
				return await f();
			} catch (e) {
				// A stopped runner tries no more: its exit must not wait.
				if (!(e instanceof HubAway) || this.stopped || Date.now() > until)
					throw e;
				await new Promise((r) => setTimeout(r, 1000));
			}
		}
	}

	/** ticketCall that waits for the hub to come back first (whenHub). */
	ticketCallPatient(id: number, op: string, args: Record<string, unknown>) {
		return this.whenHub(() => this.ticketCall(id, "runner", op, args));
	}

	/** A progress note in the runner's own words, not the hub's; the hub may be back later. */
	async runnerNote(ticket: number, sessionId: string, text: string) {
		for (let i = 0; i < 20 && !this.hub.connected && !this.stopped; i++)
			await new Promise((res) => setTimeout(res, 500));
		await this.ticketCall(ticket, sessionId, "progress", {
			text: `runner: ${text}`,
		}).catch((e) =>
			this.log(`ticket ${ticketRef(ticket)} progress: ${(e as Error).message}`),
		);
	}

	/** The hub's `ticket show`: the ticket, its log and its prerequisites. */
	/**
	 * The ticket as the hub has it now. `withImages` (FOX-97): its images
	 * too, fetched apart (show never carries them), for a grant check or a
	 * new session's first message.
	 */
	async show(id: number, withImages = false) {
		const r = (await this.ticketCall(id, "-", "show", {})) as {
			ticket: Ticket;
			events: TicketEvent[];
			dependencies?: DependencyInfo[];
			refs?: Omit<TicketRef, "text">[];
		};
		if (withImages)
			r.ticket.images = (
				(await this.ticketCall(id, "runner", "images", {})) as {
					images: ImageAttachment[];
				}
			).images;
		return r;
	}

	/** The hub took our signature: paired (report status and costs) or pending. */
	#onAuthState(
		state: "paired" | "pending",
		id?: RunnerId,
		name?: string,
		hubCommit?: string,
	) {
		this.hubSaid = state;
		if (state === "pending") {
			this.log(
				`hub: waiting for approval in /admin, pairing code ${this.#code}`,
			);
			return;
		}
		this.log(
			`hub: paired as ${id ?? "?"}${name ? ` (${name})` : ""}, code ${this.#code}`,
		);
		this.#runnerId = id;
		this.#hubCommit = hubCommit;
		// The hub went back to this runner's version: nothing to pause for.
		if (this.update.pausing && !this.behind) void this.#endUpdate();
		// Before maybeRestart, which then has no change to send again.
		this.sendStatus();
		if (this.#followDue()) {
			this.log(
				`hub runs ${hubCommit?.slice(0, 8)}, this runner ${this.#appCommit?.slice(0, 8)}: following once idle`,
			);
			void this.maybeRestart();
		}
		// FOX-122: the hub ends the jobs it sent an earlier process of this
		// runner (or this one, lost on the way) that are not running here.
		this.ticketCall(undefined, "runner", "test.running", {
			jobs: [...this.testJobs.running],
		}).catch((e) => this.log(`test.running: ${(e as Error).message}`));
		this.errorStops.publish();
		// Turns may have ended while the hub was out of reach.
		for (const [id, at] of this.reports.plannersUnsent)
			this.reports.reportPlanner(id, at);
		void this.sessions.idsByTicket().then(async (ids) => {
			void this.reports.reportCosts(ids);
			// Tickets the owner moved away while this runner was off (FOX-65).
			for (const [t, known] of ids)
				if (await this.sessions.ticketSession(t, [], known))
					await this.closings.dropIfMoved(t);
			// Tickets cancelled while it was off, or before FOX-102: one list
			// of the hub's cancelled tickets, not a show per ticket.
			if (!ids.size) return;
			const cancelled = await this.closings.cancelledTickets();
			for (const [t, known] of ids)
				if (cancelled.has(t) && (await this.sessions.leftOf(t, known)))
					await this.closings.cleanUpCancelled(t);
		});
		for (const id of this.closings.closedPlanners.ids)
			this.closings.plannerClosed(id);
		if (this.quotaWatch.cutOff.size) this.quotaWatch.look();
	}

	/** Work that rests on a signature the hub stored. */
	async #onSigned(f: SignedWork) {
		if (f.t === "start")
			return this.starts.autoStart(f.ticket, f.resume === true, f.agent);
		if (f.t === "daily") return this.testJobs.daily(f.repo, f.last, f.cloud);
		if (f.t === "weekly") return this.weekly.check(f.repo, f.config);
		if (f.t === "test.job") return this.testJobs.testJob(f);
		if (f.t === "deploy.job") return this.deploys.job(f);
		return this.hub.send({
			t: "grant.checked",
			rid: f.rid,
			...(await this.starts.grantProblem(f.ticket, f.grant).then(
				(error) => error && { error },
				(e: Error) => ({ error: e.message }),
			)),
		});
	}

	async #onFrame(f: Exclude<HubToRunnerFrame, Pong>) {
		if (f.t === "challenge") {
			this.log(`hub: challenge received, pairing code ${this.#code}`);
			return this.hub.send({
				t: "auth",
				sig: await signRunnerAuth(this.key, f.nonce),
			});
		}
		if (f.t === "auth.state")
			return this.#onAuthState(f.state, f.id, f.name, f.hubCommit);
		if (f.t === "thresholds") {
			// At once: a `start` may be the next frame.
			this.agents.thresholds = new Map(
				f.accounts.map((a) => [a.account, thresholdShares(a)]),
			);
			return this.quotaWatch.look();
		}
		if (f.t === "repos") {
			this.repos.hubRepos = f.repos;
			// A list sent before this frame may have added the settings' signer.
			void this.devices.settled().then(() => this.deploys.noteSettings());
			return void this.agents.selfCheck();
		}
		if (f.t === "devices") {
			const adopted = await this.devices.offer(f.list).catch((e: Error) => {
				this.log(`device list not taken: ${e.message}`);
				return [];
			});
			if (adopted.length) this.devicesTaken(adopted);
			return;
		}
		if (f.t === "cancelled") return this.closings.cleanUpCancelled(f.ticket);
		if (f.t === "planned") return this.closings.closePlanned(f.session);
		if (f.t === "deploy.state") return this.deploys.state(f);
		if (f.t === "ticket.result") {
			const c = this.#ticketCalls.get(f.rid);
			this.#ticketCalls.delete(f.rid);
			if (f.ok) c?.resolve(f.result);
			else c?.reject(new Error(f.error ?? "ticket op failed"));
			return;
		}
		if (f.t !== "cmd") {
			// A list sent before this frame may just have removed the device
			// whose signature it rests on.
			await this.devices.settled();
			return this.#onSigned(f);
		}
		const { conn, env } = f;
		try {
			if (env.type === "pair.request")
				return await this.control.onPairRequest(conn, env);
			if (env.type === "pair.cancel")
				return await this.control.onPairCancel(env);
			// A list sent before this command may just have removed its sender.
			await this.devices.settled();
			const v = await this.#verifier.verify(env);
			if (!v.ok) {
				this.log(`refused ${env.type} from ${env.from}: ${v.reason}`);
				return await this.#ack(conn, env.id, { ok: false, error: v.reason });
			}
			const parsed = parseCommandBody(env.type, env.body);
			if (!parsed.ok)
				return await this.#ack(conn, env.id, {
					ok: false,
					error: parsed.error,
				});
			const refused =
				env.type === "session.create" &&
				createFor(parsed.body as SessionCreate, this.#runnerId);
			if (refused) {
				this.log(
					`refused ${env.type} from ${env.from} (${this.#runnerId}): ${refused}`,
				);
				return await this.#ack(conn, env.id, { ok: false, error: refused });
			}
			// Moving its own code to the hub's (FOX-68): no new work until the
			// restart, whose sessions would run the CLI mid-move.
			if (this.restarting && NEW_WORK.has(env.type))
				return await this.#ack(conn, env.id, {
					ok: false,
					error: RESTARTING,
				});
			const result = await this.#dispatch(
				env.type as Exclude<CommandType, PairingCommand>,
				parsed.body,
			);
			await this.#ack(conn, env.id, { ok: true, result });
		} catch (e) {
			await this.#ack(conn, env.id, { ok: false, error: (e as Error).message });
		}
	}

	async #dispatch(
		type: Exclude<CommandType, PairingCommand>,
		body: unknown,
	): Promise<unknown> {
		switch (type) {
			case "session.create": {
				const {
					cwd,
					prompt,
					title,
					worktree,
					manager,
					planner,
					planConcept,
					deployScript,
					triage,
					report,
					concept,
					ticket,
					images,
					agent: named,
				} = body as SessionCreate;
				// The page checked them too; the runner never trusts that (FOX-95).
				const problem = sendProblem(prompt, images);
				if (problem) throw new Error(problem);
				// FOX-177: the agent named, else the first; for a ticket see starts.#ticketAgent.
				const agent = ticket ? undefined : this.agents.agentOrThrow(named).id;
				// In no repo (FOX-138): nothing to look up, clone or read.
				if (concept || report) {
					const sessionId = await this.sessions.create(
						cwd,
						outgoingText(prompt),
						{ title, concept, report, images, agent },
					);
					const role = concept ? `concept ${concept.id ?? "idea"}` : "report";
					this.log(`session ${sessionId} (${role})`);
					return { sessionId };
				}
				// The page's cwd is relative to this runner's home (FOX-59).
				const dir = this.repos.cwd(cwd);
				// A listed repo's first use here clones it (FOX-128).
				const listed = ticket
					? undefined
					: repoAtDir(dir, this.repos.list, this.repos.root);
				if ((deployScript || triage) && !listed)
					throw new Error(`${cwd} is not a listed repo`);
				const clone = listed && (await this.repos.cloneProblem(listed.name));
				if (clone) throw new Error(clone);
				const sessionId = ticket
					? await this.starts.startTicket(ticket, { prompt, agent: named })
					: await this.sessions.create(dir, outgoingText(prompt), {
							title,
							worktree,
							manager,
							planner,
							planConcept,
							deployScript: deployScript ? listed?.name : undefined,
							triage: triage ? listed?.name : undefined,
							images,
							agent,
						});
				this.log(
					`session ${sessionId} in ${cwd}${worktree ? " (worktree)" : ""}${manager ? " (manager)" : ""}${planner ? " (planner)" : ""}${deployScript ? " (deploy script)" : ""}${triage ? " (triage)" : ""}`,
				);
				return { sessionId };
			}
			case "session.close": {
				const { sessionId, interrupt } = body as SessionClose;
				if (!interrupt) return this.closings.close(sessionId);
				// Only for 轉成草稿's unbound planner: nothing else needs it.
				if (!(await this.sessions.isPlanner(sessionId)))
					throw new Error("session.close interrupt is for planners only");
				void this.closings.interruptAndClose(sessionId);
				return { sessionId };
			}
			case "session.archive":
				return this.closings.archive(body as SessionArchive);
			case "session.mark": {
				const { sessionId, marked } = body as SessionMark;
				await this.sessions.setMarked(sessionId, marked);
				await this.tellSession(sessionId);
				return { sessionId };
			}
			case "session.inspect":
				return {
					items: await this.sessions.inspect(
						(body as SessionInspectRequest).sessionId,
					),
				};
			case "session.send": {
				const { sessionId, text, uuid, images } = body as SessionSend;
				const problem = sendProblem(text, images);
				if (problem) throw new Error(problem);
				await this.sessions.send(sessionId, outgoingText(text), uuid, images);
				return { sessionId };
			}
			case "session.allowTickets": {
				const { sessionId } = body as SessionAllowTickets;
				await this.sessions.allowTickets(sessionId, ALLOW_TICKETS_TEXT);
				return { sessionId };
			}
			case "session.interrupt": {
				const { sessionId } = body as SessionInterrupt;
				const answered = await this.quotaWatch.ownerInterrupt(sessionId);
				if (!answered)
					throw new Error(
						`claude did not answer the interrupt in ${sessionId}`,
					);
				return { sessionId };
			}
			case "session.withdraw": {
				const { sessionId, uuid } = body as SessionWithdraw;
				const withdrawn = await this.sessions.withdraw(sessionId, uuid);
				this.log(
					`withdraw ${uuid} in ${sessionId}: ${withdrawn ? "taken back" : "already read"}`,
				);
				return { sessionId, withdrawn } satisfies SessionWithdrawn;
			}
			case "session.answer": {
				const a = body as SessionAnswer;
				await this.sessions.answer(a);
				this.log(`answer ${a.decision} ${a.requestId} in ${a.sessionId}`);
				return { sessionId: a.sessionId };
			}
			case "session.list": {
				const sessions = await this.sessions.list();
				return { sessions: sessions.map((s) => this.#listed(s)) };
			}
			case "session.commands": {
				const { sessionId } = body as SessionCommandsRequest;
				const cwd = await this.sessions.commandsDir(sessionId);
				if (!cwd) throw new Error(`no such session: ${sessionId}`);
				// Grok has no list of commands to ask for.
				const agent = this.agents.get(await this.sessions.agentIn(sessionId));
				if (
					agent?.kind === "grok" ||
					!(await this.sessions.takesCommands(sessionId))
				)
					return { commands: [] };
				return { commands: await this.#slash.list(cwd) };
			}
			case "runner.autostart": {
				const { on } = body as AutoStartSet;
				if (on) {
					await this.shutdown.end();
					await this.update.end(true);
					this.#migrationPaused = false;
				} else await this.settings.set({ autoStart: false });
				this.log(`auto-start ${on ? "on" : "paused"}`);
				this.sendStatus();
				if (this.quotaWatch.cutOff.size) this.quotaWatch.look();
				return { autoStart: on };
			}
			case "runner.shutdown":
				await this.shutdown.prepare();
				return {};
			case "runner.update":
				await this.update.pause();
				return {};
			case "runner.retention": {
				const { days } = body as RetentionSet;
				await this.settings.set({ retentionDays: days });
				this.log(`archived sessions kept ${days} days`);
				this.sendStatus();
				// At once, not at the next round (FOX-108); the ack does not
				// wait for it (deleting big worktrees can take a while).
				void this.#cleanup();
				return { retentionDays: days };
			}
			case "runner.login":
				return this.agents.runLogin(body as RunnerLogin);
			case "repo.init":
				return this.repos.initRepo(body as RepoInit);
			case "runner.devices": {
				const { list } = body as CommandBodies["runner.devices"];
				const adopted = list ? await this.devices.start(list) : [];
				if (adopted.length) this.devicesTaken(adopted);
				return this.devices.accepted;
			}
			case "repo.lore":
				return this.repos.lore(body as RepoLore);
			case "repo.read":
				return this.repos.readFile(body as RepoRead);
			case "repo.gallery":
				return this.repos.gallery(body as RepoGalleryRead);
			case "agent.add":
				return this.agents.addAgent(body as AgentAdd);
			case "agent.label":
				return this.agents.labelAgent(body as AgentLabel);
			case "agent.delete":
				return this.agents.deleteAgent(body as AgentDelete);
			case "ticket.accept": {
				const { ticket, conflictAuth } = body as TicketAccept;
				if (this.accepts.accepting.has(ticket))
					throw new Error(
						`ticket ${ticketRef(ticket)} is already being accepted`,
					);
				void this.accepts.queueAccept(ticket, conflictAuth);
				return { ticket, started: true };
			}
			case "session.history": {
				const { sessionId, fromSeq, before } = body as SessionHistoryRequest;
				return before === undefined
					? this.sessions.history(sessionId, fromSeq ?? 0)
					: this.sessions.historyBefore(sessionId, before);
			}
		}
	}

	async #sign<T extends RunnerType>(type: T, body: RunnerBodies[T]) {
		return signEnvelope(this.key, type, body);
	}

	async sendTo<T extends RunnerType>(
		conn: string,
		type: T,
		body: RunnerBodies[T],
	) {
		this.hub.send({ t: "send", to: conn, env: await this.#sign(type, body) });
	}

	async broadcast<T extends RunnerType>(type: T, body: RunnerBodies[T]) {
		this.hub.send({ t: "send", env: await this.#sign(type, body) });
	}

	/** A listed repo as the list has it, the same on every runner. */
	#listed(s: SessionInfo): SessionInfo {
		const r =
			repoAtDir(s.repo, this.repos.list, this.repos.root) ??
			repoOfLegacyPath(s.repo, this.repos.list);
		return r ? { ...s, repo: r.path } : s;
	}

	#telling: Promise<void> = Promise.resolve();
	readonly #toTell = new Map<string, Promise<void>>();

	/**
	 * Sends every page what the session list says about `sessionId` now. One at
	 * a time, so an older state never arrives after a newer one.
	 */
	tellSession(sessionId: string): Promise<void> {
		const queued = this.#toTell.get(sessionId);
		if (queued) return queued;
		this.#telling = this.#telling
			.then(async () => {
				this.#toTell.delete(sessionId);
				const s = await this.sessions.info(sessionId);
				await this.broadcast("session.state", {
					sessionId,
					session: s ? this.#listed(s) : null,
				});
			})
			.catch((e: Error) =>
				this.log(`session ${sessionId}: state not sent: ${e.message}`),
			);
		this.#toTell.set(sessionId, this.#telling);
		return this.#telling;
	}

	async #ack(
		conn: string,
		re: string,
		r: { ok: boolean; error?: string; result?: unknown },
	) {
		await this.sendTo(conn, "ack", { re, ...r });
	}
}
