import {
	type AgentCaps,
	type AgentRef,
	type AgentStatus,
	type AgentView,
	ALL_CAPS,
	accountQuota,
	agentRunsTicket,
	type CancelledTicketFrame,
	type CmdTarget,
	canonicalJson,
	type DailyTestFrame,
	type DeployJobFrame,
	type DeployStateFrame,
	type DeviceList,
	DRAW_KINDS,
	type HubToBrowserFrame,
	type HubToRunnerFrame,
	handlesRepo,
	latestWindows,
	MAX_FRAME,
	MAX_RUNNERS,
	NO_RUNNER,
	newNonce,
	OFFLINE_GRACE_MS,
	parseBrowserFrame,
	parseRunnerFrame,
	type QuotaReport,
	RERUN_MS,
	type Repo,
	type RunnerCaps,
	type RunnerClaude,
	type RunnerEnv,
	type RunnerFrame,
	type RunnerId,
	type RunnerInstall,
	type RunnerLimits,
	type RunnerSettings,
	type RunnerShutdown,
	type RunnerState,
	type RunnerUpdate,
	type RunnerView,
	repoOfCwd,
	repoOffText,
	runnerKeyCode,
	type StartTicketFrame,
	sameAgent,
	standbyFor,
	type TestJobFrame,
	type Ticket,
	type TicketOpFrame,
	thresholdShares,
	ticketRef,
	verifyRunnerAuth,
	type WeeklyCheckFrame,
	withoutImages,
} from "@fox/shared";
import { type AccountUse, addSpent, addWindow } from "./account-use.ts";
import {
	agentSettingsOf,
	type PairedRunner,
	RunnerError,
	RunnerStore,
} from "./runners.ts";

/** One end of a WebSocket, as the relay sees it. */
export interface Peer {
	send(data: string): void;
	close(code?: number, reason?: string): void;
}

/** Pending (unknown key, signed its challenge) connections at once; more are closed. */
export const MAX_PENDING = 4;

/** A new chat with runners online, none of which takes new chats (FOX-121). */
export const NO_CHAT_RUNNER = "No online runner takes new chats";

/**
 * A command that starts a new chat (FOX-121): a session.create without a
 * ticket (新對話, planners). Only the envelope's type and that one field
 * are read; the runner still checks the signature.
 */
function newChat(env: { type: string; body: unknown }): boolean {
	if (env.type !== "session.create") return false;
	const b = env.body;
	return !(typeof b === "object" && b !== null && "ticket" in b && b.ticket);
}

/** WebSocket close codes the hub uses on runner connections. */
export const CLOSE = {
	replaced: 4000,
	authFailed: 4001,
	revoked: 4002,
	tooManyPending: 4003,
	handshakeTimeout: 4004,
} as const;

/**
 * One runner connection. `new` → hello → `challenged` → auth → `verifying`
 * → `paired` (its record's runner: the live connection of that runner id)
 * or `pending` (unknown key; nothing but ping and status until the owner
 * approves it).
 */
interface Conn {
	peer: Peer;
	state: "new" | "challenged" | "verifying" | "pending" | "paired" | "closed";
	pub?: string;
	/** Name hint from hello (RUNNER_NAME, else its host name). */
	hint?: string;
	/** The commit its code was started from (hello, FOX-68). */
	commit?: string;
	code?: string;
	nonce?: string;
	since: string;
	/** Its runner id, once paired. */
	id?: RunnerId;
	autoStart?: boolean;
	quota?: QuotaReport;
	env?: RunnerEnv;
	/** Tickets whose 驗收 runs or waits its turn on it now (status frame, FOX-96). */
	accepting?: number[];
	/** Those of them still waiting (status frame, FOX-214). */
	acceptQueued?: number[];
	/** It has a Claude cloud task to send tests to (status frame, FOX-278, FOX-322). */
	dailyCloud?: true;
	/** It prepares for a shutdown of its machine (status frame, FOX-262). */
	shutdown?: RunnerShutdown;
	/** It runs an older version than this hub (status frame, FOX-416). */
	update?: RunnerUpdate;
	/** Its claude login and work (status frame, FOX-105). */
	claude?: RunnerClaude;
	/** Its claude config dir and repo root (status frame, FOX-107). */
	install?: RunnerInstall;
	/** Its claude CLI's version (status frame, FOX-223). */
	claudeVersion?: string;
	/** Days it keeps archived sessions (status frame, FOX-108). */
	retentionDays?: number;
	/** Its agents (status frame, FOX-177); undefined = a runner from before. */
	agents?: AgentStatus[];
	timer?: ReturnType<typeof setTimeout>;
}

/**
 * This runner's own status as far as a change should make the scheduler
 * forget its ask to it: all of it but the quota windows (those feed every
 * runner's account gate, FOX-56, and only make it look again).
 */
function schedulingKey(c: Conn): string {
	const gate = (q?: QuotaReport) => {
		const { windows: _, ...g } = q ?? {};
		return g;
	};
	return JSON.stringify([
		c.autoStart,
		Boolean(c.shutdown), // not its count
		Boolean(c.update?.pausing),
		gate(c.quota),
		c.env,
		c.claude?.account,
		c.dailyCloud,
		c.agents?.map((a) => [a.id, a.problem, a.claude.account, gate(a.quota)]),
	]);
}

/** An agent as `GET /admin/api/runners` lists it (FOX-177): its switches. */
export type AgentListed = Pick<AgentView, "id" | "kind" | "caps">;

/** Every quota window a runner reported, its agents' too (FOX-177). */
const windowsKey = (c: Conn): string =>
	JSON.stringify([c.quota?.windows, c.agents?.map((a) => a.quota?.windows)]);

/** The agent's own login problem, or that the runner has no such agent (FOX-177). */
const missingAgent = (agent: string) =>
	`No agent ${agent} on this runner: add one on its Runner card`;

/** A pending runner as /admin lists it. */
export interface PendingRunner {
	pub: string;
	code: string;
	/** The name 核准 is prefilled with: its hint, made unique (FOX-106). */
	name: string;
	since: string;
}

/** A pairing record as /admin lists it. */
export interface PairedRunnerView extends PairedRunner {
	code: string;
	/** This runner is connected right now. */
	online: boolean;
}

export interface RelayOptions {
	/** The pairing table (default: an empty in-memory one). */
	store?: RunnerStore;
	/** A connection that has not signed its challenge by then is closed. Default 30s. */
	handshakeMs?: number;
	/** The hub clock (offline times, the account's quota). Default Date.now. */
	now?: () => number;
	/** See OFFLINE_GRACE_MS (tests shorten it). */
	graceMs?: number;
	/** How often the browsers' status frame is checked for a change by time alone. Default RERUN_MS. */
	statusMs?: number;
	/**
	 * The commit this hub runs, told to every runner as it is admitted
	 * (FOX-68: a runner with older code follows it). Undefined: not told.
	 */
	hubCommit?: () => string | undefined;
	/** The repo list every paired runner is sent (FOX-128). Default none. */
	repos?: () => readonly Repo[];
	/** Every version of the shared device list, oldest first. Default none. */
	deviceLists?: () => readonly DeviceList[];
	log?: (m: string) => void;
}

/**
 * Passes signed envelopes between the runners and browsers. It reads only
 * the outer frame; it cannot verify or forge what is inside, and it never
 * acts on a command itself.
 *
 * Runner identity: every runner connection proves it holds the key it
 * named in hello by signing a fresh nonce. A key on the pairing table
 * is its record's runner (FOX-106: any number of them), replacing only the
 * same key's older connection; an
 * unknown key waits as pending until the owner approves it.
 *
 * Browser commands (FOX-44) go where the outer frame says: a runner id, or
 * `auto` = the first runner online in the owner's order (absent = `auto`,
 * FOX-59). With nobody there the browser gets `cmd.error` at once. Each
 * runner decides itself what it takes.
 */
export class Relay {
	/** Runs a ticket op from a runner; throws to refuse. */
	onTicket?: (f: TicketOpFrame, from: RunnerId) => unknown;
	/** A runner came, went or reported a new status. */
	onRunnerChange?: (id: RunnerId) => void;
	/** A ticket changed (after browsers were told). */
	onTicketChanged?: (id: number) => void;
	/** The owner reordered the runners or set their limits or capabilities (the scheduler and the test queue pick by them). */
	onSchedulingChange?: () => void;
	/** The unfinished tickets that ran with an agent (FOX-177: its delete is refused while any). */
	unfinishedOn?: (runner: RunnerId, agent: string) => number[];
	readonly #store: RunnerStore;
	readonly #handshakeMs: number;
	readonly #log: (m: string) => void;
	/** Each paired runner's live connection, by runner id. */
	readonly #live = new Map<RunnerId, Conn>();
	readonly #conns = new Map<Peer, Conn>();
	readonly #browsers = new Map<string, Peer>();
	/** grant.check asks waiting for their runner's answer (FOX-65), by rid. */
	readonly #grantChecks = new Map<
		string,
		{ id: RunnerId; done: (error: string | undefined) => void }
	>();
	readonly #now: () => number;
	readonly #graceMs: number;
	readonly #hubCommit?: () => string | undefined;
	readonly #repos: () => readonly Repo[];
	readonly #deviceLists: () => readonly DeviceList[];
	/** When the hub started: offline since then, for a runner not connected since. */
	readonly #startedAt: number;
	/** Since when each runner is offline (FOX-56), once it has gone. */
	readonly #offSince = new Map<RunnerId, number>();
	/** Each runner's last quota report, kept after it goes offline (one account). */
	readonly #lastQuota = new Map<RunnerId, QuotaReport>();
	/**
	 * Each runner's last reported login (FOX-105), shown on its card while
	 * it is offline. Memory only: a hub restart forgets it.
	 */
	readonly #lastLogin = new Map<RunnerId, RunnerClaude>();
	/** Each runner's last reported agents (FOX-177), kept while it is offline. */
	readonly #lastAgents = new Map<RunnerId, AgentStatus[]>();
	/** Runners whose last status said auto-start off: nothing waits for one away. */
	readonly #paused = new Set<RunnerId>();
	/**
	 * Every statusMs (FOX-77): the frame's account gates and a waiting runner's
	 * standby (FOX-56) change by time alone at a quota reset or a grace end.
	 */
	readonly #statusTimer: NodeJS.Timeout;
	/** The status frame last sent to every browser, as `statusKey` gives it. */
	#lastStatus?: string;

	constructor(o: RelayOptions = {}) {
		this.#store = o.store ?? new RunnerStore(":memory:");
		this.#handshakeMs = o.handshakeMs ?? 30_000;
		this.#log = o.log ?? (() => {});
		this.#now = o.now ?? Date.now;
		this.#graceMs = o.graceMs ?? OFFLINE_GRACE_MS;
		this.#hubCommit = o.hubCommit;
		this.#repos = o.repos ?? (() => []);
		this.#deviceLists = o.deviceLists ?? (() => []);
		this.#startedAt = this.#now();
		this.#statusTimer = setInterval(
			() => this.#broadcastStatus(true),
			o.statusMs ?? RERUN_MS,
		);
		this.#statusTimer.unref();
	}

	/** Stops the periodic status check. */
	close() {
		clearInterval(this.#statusTimer);
	}

	runnerConnected(peer: Peer) {
		const c: Conn = { peer, state: "new", since: new Date().toISOString() };
		c.timer = setTimeout(() => {
			if (c.state === "new" || c.state === "challenged")
				this.#drop(c, CLOSE.handshakeTimeout, "runner auth timed out");
		}, this.#handshakeMs);
		c.timer.unref?.();
		this.#conns.set(peer, c);
	}

	async runnerMessage(peer: Peer, raw: string) {
		const c = this.#conns.get(peer);
		if (!c || c.state === "closed") return;
		const f = parseRunnerFrame(raw);
		if (!f) return;
		if (f.t === "ping") return send(peer, { t: "pong" });
		if (c.state === "new") {
			if (f.t !== "hello") return this.#refuseTicket(c, f);
			c.pub = f.runnerPub;
			c.hint = f.name;
			c.commit = f.commit;
			c.nonce = newNonce();
			c.state = "challenged";
			return send(peer, { t: "challenge", nonce: c.nonce });
		}
		if (c.state === "challenged") {
			if (f.t !== "auth") return this.#refuseTicket(c, f);
			const nonce = c.nonce as string;
			c.nonce = undefined; // one answer per challenge
			c.state = "verifying";
			const ok = await verifyRunnerAuth(c.pub as string, nonce, f.sig);
			if (c.state !== "verifying") return; // closed meanwhile
			if (!ok) {
				this.#log("runner: challenge signature refused");
				return this.#drop(c, CLOSE.authFailed, "runner auth failed");
			}
			c.code = await runnerKeyCode(c.pub as string);
			if (c.state !== "verifying") return;
			clearTimeout(c.timer);
			return this.#admit(c);
		}
		if (c.state === "pending") {
			if (f.t === "status") {
				c.autoStart = f.autoStart;
				c.quota = f.quota;
				c.env = f.env;
				c.accepting = f.accepting;
				c.acceptQueued = f.acceptQueued;
				c.dailyCloud = f.dailyCloud;
				c.shutdown = f.shutdown;
				c.update = f.update;
				c.claude = f.claude;
				c.install = f.install;
				c.claudeVersion = f.claudeVersion;
				c.retentionDays = f.retentionDays;
			}
			return this.#refuseTicket(c, f);
		}
		if (c.state !== "paired") return this.#refuseTicket(c, f);
		const id = c.id as RunnerId;
		if (f.t === "hello" || f.t === "auth") return;
		if (f.t === "grant.checked") {
			const ask = this.#grantChecks.get(f.rid);
			if (ask?.id === id) ask.done(f.error);
			return;
		}
		if (f.t === "status") {
			const before = schedulingKey(c);
			const windowsBefore = windowsKey(c);
			c.autoStart = f.autoStart;
			if (f.autoStart === false) this.#paused.add(id);
			else this.#paused.delete(id);
			c.quota = f.quota;
			c.env = f.env;
			c.accepting = f.accepting;
			c.acceptQueued = f.acceptQueued;
			c.dailyCloud = f.dailyCloud;
			c.shutdown = f.shutdown;
			c.update = f.update;
			c.claude = f.claude;
			c.install = f.install;
			c.claudeVersion = f.claudeVersion;
			c.retentionDays = f.retentionDays;
			c.agents = f.agents;
			if (f.agents) {
				this.#lastAgents.set(id, f.agents);
				// A deleted agent's switches go with it (ids are never reused).
				const listed = new Set(f.agents.map((a) => a.id));
				const kept = [
					...Object.keys(this.#store.agentSettings()[id] ?? {}),
					...this.#store
						.agentOrder()
						.flatMap((a) => (a.runner === id ? [a.agent] : [])),
				];
				for (const a of kept) if (!listed.has(a)) this.#store.dropAgent(id, a);
			}
			if (f.claude) {
				const { loggedIn, plan, expiresAt, account, email } = f.claude;
				this.#lastLogin.set(id, {
					...(loggedIn !== undefined && { loggedIn }),
					...(plan && { plan }),
					...(expiresAt && { expiresAt }),
					...(account && { account }),
					...(email && { email }),
				});
			}
			// The latest report is the runner's, even one with no quota at all.
			if (f.quota) this.#lastQuota.set(id, f.quota);
			else this.#lastQuota.delete(id);
			const totalsMoved = this.#measure(id, f.agents ?? []);
			this.#broadcastStatus();
			// A status that moves nothing but the quota windows must not make
			// the scheduler forget its ask; they still feed every runner's
			// account gate (FOX-56), so it looks again without forgetting.
			if (schedulingKey(c) !== before) this.onRunnerChange?.(id);
			else if (totalsMoved || windowsKey(c) !== windowsBefore)
				this.onSchedulingChange?.();
			return;
		}
		if (f.t === "ticket") {
			let reply: HubToRunnerFrame;
			try {
				if (!this.onTicket) throw new Error("tickets are not enabled");
				const result = this.onTicket(f, id);
				reply = { t: "ticket.result", rid: f.rid, ok: true, result };
			} catch (e) {
				reply = {
					t: "ticket.result",
					rid: f.rid,
					ok: false,
					error: (e as Error).message,
				};
			}
			// FOX-119: a frame over MAX_FRAME would be dropped by the runner,
			// which then waits for an answer that never comes.
			const data = JSON.stringify(reply);
			if (data.length <= MAX_FRAME) return sendRaw(peer, data);
			return send(peer, {
				t: "ticket.result",
				rid: f.rid,
				ok: false,
				error: `the answer to ticket ${f.op} is too big to send (${data.length} chars, frame limit ${MAX_FRAME})`,
			});
		}
		const out: HubToBrowserFrame = { t: "evt", env: f.env };
		if (f.to === undefined)
			for (const b of this.#browsers.values()) send(b, out);
		else {
			const b = this.#browsers.get(f.to);
			if (b) send(b, out);
		}
	}

	/** Ticket ops from a connection that is no paired runner get a refusal. */
	#refuseTicket(c: Conn, f: RunnerFrame) {
		if (f.t !== "ticket") return;
		send(c.peer, {
			t: "ticket.result",
			rid: f.rid,
			ok: false,
			error:
				c.state === "pending"
					? "runner not approved yet (pair it in /admin)"
					: "runner not authenticated",
		});
	}

	/** Signed its challenge: be its runner, or wait as pending. */
	#admit(c: Conn) {
		const pub = c.pub as string;
		const rec = this.#store.get(pub);
		if (rec) return this.#takeSlot(c, rec);
		// The same key reconnecting while its old pending socket lingers.
		for (const o of this.#conns.values())
			if (o !== c && o.state === "pending" && o.pub === pub)
				this.#drop(o, CLOSE.replaced, "replaced by a newer runner connection");
		if (this.#pending().length >= MAX_PENDING) {
			this.#log(`runner ${c.code}: refused, ${MAX_PENDING} already pending`);
			return this.#drop(
				c,
				CLOSE.tooManyPending,
				"too many runners waiting for approval",
			);
		}
		c.state = "pending";
		send(c.peer, { t: "auth.state", state: "pending" });
		this.#log(
			`runner ${c.code}${c.hint ? ` (${c.hint})` : ""}: pending approval in /admin`,
		);
		this.#runnersChanged();
	}

	/**
	 * Runner `id`'s current connection, as an opaque token (FOX-122: a test
	 * job remembers the connection it was sent on).
	 */
	connOf(id: RunnerId): object | undefined {
		return this.#live.get(id);
	}

	/** Connection `c` is runner `rec` now; the same key's older connection is closed. */
	#takeSlot(c: Conn, rec: PairedRunner) {
		c.state = "paired";
		c.id = rec.id;
		const old = this.#live.get(rec.id);
		if (old && old !== c) {
			// Pages see it offline first: what they sent on the old connection
			// has no answer, so they give up on it and read again (FOX-276).
			this.#live.delete(rec.id);
			this.#broadcastStatus();
			old.state = "closed";
			this.#conns.delete(old.peer);
			try {
				old.peer.close(CLOSE.replaced, "replaced by a newer runner connection");
			} catch {}
		}
		this.#live.set(rec.id, c);
		this.#offSince.delete(rec.id);
		const hubCommit = this.#hubCommit?.();
		// Before it is paired: it may start or resume work right after that.
		send(c.peer, this.#thresholdsFrame());
		for (const list of this.#deviceLists())
			send(c.peer, { t: "devices", list });
		send(c.peer, {
			t: "auth.state",
			state: "paired",
			id: rec.id,
			name: rec.name,
			...(hubCommit && { hubCommit }),
		});
		send(c.peer, this.#reposFrame());
		this.#log(`runner ${c.code} (${rec.name}): online as ${rec.id}`);
		this.#broadcastStatus();
		this.onRunnerChange?.(rec.id);
		this.#runnersChanged();
	}

	/** Close a connection now and forget it (its socket's close event is a no-op then). */
	#drop(c: Conn, code: number, reason: string) {
		try {
			c.peer.close(code, reason);
		} catch {}
		this.runnerClosed(c.peer);
	}

	runnerClosed(peer: Peer) {
		const c = this.#conns.get(peer);
		if (!c) return;
		this.#conns.delete(peer);
		clearTimeout(c.timer);
		const was = c.state;
		c.state = "closed";
		if (was === "pending") return this.#runnersChanged();
		if (was !== "paired" || !c.id || this.#live.get(c.id) !== c) return;
		this.#live.delete(c.id);
		this.#offSince.set(c.id, this.#now());
		this.#broadcastStatus();
		this.onRunnerChange?.(c.id);
		this.#runnersChanged();
	}

	#pending(): Conn[] {
		return [...this.#conns.values()].filter((c) => c.state === "pending");
	}

	/** What /admin lists: pending connections, and every pairing record. */
	async runners(): Promise<{
		pending: PendingRunner[];
		paired: PairedRunnerView[];
		order: RunnerId[];
		agentOrder: Required<AgentRef>[];
		limits: RunnerLimits;
		testLimits: RunnerLimits;
		caps: Record<RunnerId, RunnerCaps>;
		repoOff: Record<RunnerId, string[]>;
		agents: Record<RunnerId, AgentListed[]>;
	}> {
		// Each unique among the paired and the pending before it (FOX-126).
		const prefilled: string[] = [];
		const pending = this.#pending().map((c) => {
			const name = this.#store.freeName(c.hint ?? "runner", prefilled);
			prefilled.push(name);
			return {
				pub: c.pub as string,
				code: c.code as string,
				name,
				since: c.since,
			};
		});
		const paired = await Promise.all(
			this.#store.list().map(async (r) => ({
				...r,
				code: await runnerKeyCode(r.pub),
				online: this.#live.get(r.id)?.pub === r.pub,
			})),
		);
		return {
			pending,
			paired,
			order: this.#store.order(),
			agentOrder: this.#namedAgents(),
			limits: this.#store.limits(),
			testLimits: this.#store.testLimits(),
			caps: this.#store.caps(),
			repoOff: this.#store.repoOff(),
			agents: Object.fromEntries(
				this.#store.list().map((r) => [
					r.id,
					this.#agentViews(r.id).map(
						({ id, kind, caps }): AgentListed => ({
							id,
							kind,
							caps,
						}),
					),
				]),
			),
		};
	}

	/**
	 * The owner switched what an agent takes (FOX-177; the Runner tab's
	 * ability matrix, FOX-224).
	 */
	setAgent(id: RunnerId, agent: string, patch: unknown): AgentCaps {
		const known = this.#agentsOf(id)?.find((a) => a.id === agent);
		if (!known)
			throw new RunnerError(`${this.nameOf(id)} has no agent ${agent}`);
		if (
			!DRAW_KINDS.includes(known.kind) &&
			(patch as { draw?: unknown } | null)?.draw !== undefined
		)
			throw new RunnerError(`a ${known.kind} agent cannot draw`);
		const a = this.#store.setAgent(id, agent, patch);
		this.#runnersChanged();
		this.#broadcastStatus();
		this.onSchedulingChange?.();
		return a;
	}

	/**
	 * The owner saved a runner's Details (FOX-303): only what they changed,
	 * all of it or, when one value is refused, nothing.
	 */
	setSettings(id: RunnerId, settings: RunnerSettings): void {
		if (!this.#store.has(id)) throw new RunnerError("no such runner");
		const { limit, testLimit, repos } = settings;
		const agents = Object.entries(settings.agents ?? {});
		this.#store.atomic(() => {
			if (limit !== undefined) this.#store.setLimits({ [id]: limit });
			if (testLimit !== undefined)
				this.#store.setTestLimits({ [id]: testLimit });
			if (repos !== undefined) this.#setRepos(id, repos);
			for (const [agent, { thresholds, total }] of agents) {
				const account = this.#agentAccount(id, agent);
				if (thresholds !== undefined)
					this.#store.setThresholds(account, thresholds);
				if (total !== undefined) this.#store.setTotal(account, total);
			}
		});
		// Every runner hears new thresholds before the scheduler runs, so none
		// drops a start they allow (FOX-197).
		if (agents.some(([, a]) => a.thresholds !== undefined)) {
			const f = this.#thresholdsFrame();
			for (const c of this.#live.values()) send(c.peer, f);
		}
		this.#runnersChanged();
		this.#broadcastStatus();
		this.onSchedulingChange?.();
	}

	/** Which repos a runner handles (FOX-149): `{name: handles}`, names from the repo list. */
	#setRepos(id: RunnerId, repos: unknown): void {
		if (repos && typeof repos === "object" && !Array.isArray(repos)) {
			const known = new Set(this.#repos().map((r) => r.name));
			const bad = Object.keys(repos).find((n) => !known.has(n));
			if (bad !== undefined)
				throw new RunnerError(`${bad} is not on the repo list`);
		}
		this.#store.setRepos(id, repos);
	}

	/** Counts what the agents of `id` just reported in their accounts' 5-hour totals. → whether one moved. */
	#measure(id: RunnerId, agents: readonly AgentStatus[]): boolean {
		// Every agent's cost before the use: a rise is made by all of them.
		const uses = new Map<string, AccountUse>();
		for (const { id: agent, claude, spent } of agents) {
			const { account } = claude;
			if (!account) continue;
			const use = uses.get(account) ?? this.#store.useOf(account);
			uses.set(
				account,
				spent === undefined ? use : addSpent(use, `${id}/${agent}`, spent),
			);
		}
		let moved = false;
		for (const [account, costs] of uses) {
			const window = latestWindows(
				this.#accountReports(account),
				this.#now(),
			).five_hour;
			const use = window ? addWindow(costs, window) : costs;
			const before = this.#store.useOf(account);
			if (canonicalJson(use) === canonicalJson(before)) continue;
			this.#store.setUse(account, use);
			if (use.cost !== before.cost) moved = true;
		}
		return moved;
	}

	#thresholdsFrame(): HubToRunnerFrame {
		return { t: "thresholds", accounts: this.#store.thresholds() };
	}

	/** The account an agent is logged in to, for a setting that belongs to it. */
	#agentAccount(id: RunnerId, agent: string): string {
		const a = this.#agentsOf(id)?.find((x) => x.id === agent);
		if (!a) throw new RunnerError(`${this.nameOf(id)} has no agent ${agent}`);
		if (!a.claude.account)
			throw new RunnerError(`${agent} is not logged in to an account`);
		return a.claude.account;
	}

	/** Its agents as it last reported them (FOX-177); undefined = never reported any. */
	#agentsOf(id: RunnerId): AgentStatus[] | undefined {
		const c = this.#live.get(id);
		return c?.agents ?? this.#lastAgents.get(id);
	}

	/**
	 * Its agents with the owner's switches, as browsers see them; online, the
	 * quota is their account's as the hub judges it (FOX-178).
	 */
	#agentViews(id: RunnerId): AgentView[] {
		const all = this.#store.agentSettings();
		return (this.#agentsOf(id) ?? []).map(({ spent: _, ...a }) => {
			const quota = this.#live.has(id)
				? withPastWindows(this.schedulingState(id, a.id).quota, a.quota)
				: a.quota;
			const total = this.#store.totalOf(a.claude.account);
			return {
				...a,
				...(quota && { quota }),
				caps: agentSettingsOf(all, id, a.id),
				thresholds: this.#store.thresholdsOf(a.claude.account),
				...(total && { total }),
			};
		});
	}

	/** It takes new chats (FOX-121): the runner's chat on, and one of its agents' (FOX-177). */
	#takesChat(id: RunnerId): boolean {
		return this.runnerState(id).caps?.chat !== false;
	}

	/** How many tickets several runners may run at once, in one go (the tests set their worlds up with it). */
	setLimits(limits: unknown): RunnerLimits {
		const l = this.#store.setLimits(limits);
		this.#runnersChanged();
		this.#broadcastStatus(); // the 工單 tab's 執行中 N／M
		this.onSchedulingChange?.();
		return l;
	}

	/** The owner turned some of a runner's capabilities on or off (its card, FOX-121). */
	setCaps(id: RunnerId, caps: unknown): RunnerCaps {
		const c = this.#store.setCaps(id, caps);
		this.#runnersChanged();
		this.#broadcastStatus(); // the cards, and the pick for new chats
		this.onSchedulingChange?.();
		return c;
	}

	/** A repo left the list: no runner keeps it off, so one added again later starts handled. */
	repoDeleted(name: string) {
		this.#store.dropRepo(name);
	}

	/** The owner reordered the runners (Runner tab). */
	setOrder(order: unknown): RunnerId[] {
		const o = this.#store.setOrder(order);
		this.#runnersChanged();
		this.#broadcastStatus(); // its pick
		this.onSchedulingChange?.();
		return o;
	}

	/** The owner reordered the agents tickets go to (Runner tab, FOX-178). */
	setAgentOrder(order: unknown): Required<AgentRef>[] {
		this.#store.setAgentOrder(order);
		this.#runnersChanged();
		this.#broadcastStatus();
		this.onSchedulingChange?.();
		return this.#namedAgents();
	}

	/** The agents of runner `id` with Draw on (FOX-217), in the owner's order. */
	drawAgents(id: RunnerId): string[] {
		const of = this.#store.agentSettings();
		return this.#namedAgents()
			.filter((a) => a.runner === id && agentSettingsOf(of, id, a.agent).draw)
			.map((a) => a.agent);
	}

	/**
	 * The order tickets go by (FOX-178), every agent of every runner not
	 * revoked, once: the ones the owner placed in their place, then the rest
	 * by the runner order, each runner's in add order. A runner whose agents
	 * are not known (none reported since the hub started) keeps its placed
	 * ones, else it is one entry of its own.
	 */
	agentOrder(): AgentRef[] {
		const placed: AgentRef[] = this.#store
			.agentOrder()
			.filter(
				(a) => this.#agentsOf(a.runner)?.some((x) => x.id === a.agent) ?? true,
			);
		const rest = this.#store.order().flatMap((runner): AgentRef[] => {
			const agents = this.#agentsOf(runner);
			if (!agents)
				return placed.some((a) => a.runner === runner) ? [] : [{ runner }];
			return agents
				.map((a) => ({ runner, agent: a.id }))
				.filter((a) => !placed.some((p) => sameAgent(p, a)));
		});
		return [...placed, ...rest];
	}

	/**
	 * The biggest 5-hour total among the accounts that can take ticket `t`
	 * (FOX-198), offline ones too; undefined while none of them has one.
	 */
	biggestTotal(t: Ticket, repos: readonly Repo[]): number | undefined {
		const totals = this.agentOrder().flatMap((ref) => {
			const r = this.runnerState(ref.runner, ref.agent);
			if (!agentRunsTicket(ref, t, r, repos)) return [];
			return this.#store.totalOf(r.account)?.usd ?? [];
		});
		return totals.length ? Math.max(...totals) : undefined;
	}

	/** agentOrder as browsers see it: the known agents. */
	#namedAgents(): Required<AgentRef>[] {
		return this.agentOrder().filter(
			(a): a is Required<AgentRef> => a.agent !== undefined,
		);
	}

	/** The first runner online in the owner's order. */
	#pick(): RunnerId | undefined {
		return this.#store.order().find((id) => this.#live.has(id));
	}

	/**
	 * The first runner online in the owner's order that takes new chats
	 * (FOX-121); given a repo, one that handles it first (FOX-149), else any
	 * such runner (FOX-167: the repo setting only steers the pick).
	 */
	#chatPick(repo?: string): RunnerId | undefined {
		const off = this.#store.repoOff();
		const chat = this.#store
			.order()
			.filter((id) => this.#live.has(id) && this.#takesChat(id));
		return (
			(repo !== undefined &&
				chat.find((id) => handlesRepo({ repoOff: off[id] }, repo))) ||
			chat[0]
		);
	}

	/**
	 * The owner approved a pending runner under a name of its own: record
	 * it, and its live connection is that runner at once. No other runner
	 * is touched (FOX-106).
	 */
	approve(pub: string, name: unknown): PairedRunner {
		const c = this.#pending().find((p) => p.pub === pub);
		if (!c)
			throw new RunnerError(
				"no pending runner with that key (it may have disconnected)",
			);
		const rec = this.#store.add(pub, name);
		this.#takeSlot(c, rec);
		return rec;
	}

	/** The owner renamed a runner (Runner tab). */
	rename(id: RunnerId, name: unknown): PairedRunner {
		const r = this.#store.rename(id, name);
		this.#runnersChanged();
		this.#broadcastStatus();
		return r;
	}

	/** Display name of a runner (its record's; the id for one never recorded). */
	nameOf(id: RunnerId): string {
		return this.#store.byId(id)?.name ?? id;
	}

	/**
	 * A runner's text for the owner with each runner id it names in
	 * parentheses, `(id)`, turned into that runner's name (FOX-126: runners
	 * know only ids).
	 */
	named(text: string): string {
		const names = new Map(this.#store.all().map((r) => [r.id, r.name]));
		return text.replace(/\(([^()\s]+)\)/g, (m, id: string) => {
			const n = names.get(id);
			return n === undefined ? m : `(${n})`;
		});
	}

	/**
	 * Revoke a runner: its key is no longer accepted and its live
	 * connection is closed at once. Its record stays (marked) so its
	 * tickets keep naming it; it counts as offline for good.
	 */
	revoke(pub: string) {
		const id = this.#store.get(pub)?.id;
		if (id === undefined || !this.#store.remove(pub))
			throw new RunnerError("no such runner");
		// Its reports no longer speak for the account (FOX-56, #accountReports).
		this.#lastQuota.delete(id);
		this.#lastLogin.delete(id);
		this.#lastAgents.delete(id);
		this.#paused.delete(id);
		this.#offSince.delete(id);
		let dropped = false;
		for (const c of [...this.#conns.values()])
			if (c.state === "paired" && c.pub === pub) {
				this.#drop(c, CLOSE.revoked, "runner revoked");
				dropped = true;
			}
		this.#log(`runner key revoked`);
		this.#runnersChanged();
		// Offline already: its grace and quota are gone all the same.
		if (!dropped) {
			this.#broadcastStatus();
			this.onRunnerChange?.(id);
		}
	}

	/** The commit that runner said its code is from (hello). */
	runnerCommit(id: RunnerId): string | undefined {
		return this.#live.get(id)?.commit;
	}

	/** Its Claude account (FOX-107: its quota group): online as it says now, offline the last known. */
	#accountOf(id: RunnerId): string | undefined {
		const s = this.#live.get(id);
		return (s ? s.claude : this.#lastLogin.get(id))?.account;
	}

	/**
	 * Connected (signed its challenge, key on the table), and what it last
	 * reported. Given an agent (FOX-177), as that agent runs work: its
	 * switches, account, quota and login; without one, the runner as a
	 * whole: it takes tickets or chats if one of its agents does.
	 */
	runnerState(id: RunnerId, agent?: string): RunnerState {
		const s = this.#live.get(id);
		const rec = this.#store.byId(id);
		const agents = this.#agentsOf(id);
		const settings = this.#store.agentSettings();
		const set = (a: string) => agentSettingsOf(settings, id, a);
		const one =
			agent === undefined ? undefined : agents?.find((a) => a.id === agent);
		let caps = this.#store.caps()[id];
		const on =
			agent === undefined ? (agents ?? []).map((a) => set(a.id)) : [set(agent)];
		if (agents && caps) {
			caps = {
				...caps,
				tickets: caps.tickets && on.some((a) => a.tickets),
				chat: caps.chat && on.some((a) => a.chat),
			};
		}
		const repoOff = this.#store.repoOff()[id];
		const account = one ? one.claude.account : this.#accountOf(id);
		const named = {
			...(rec && { name: rec.name }),
			...(account && { account }),
			...(rec?.revokedAt && { revoked: true }),
			// Only when the owner turned one off (FOX-121): absent = all on.
			...(caps && (!caps.tickets || !caps.chat) && { caps }),
			...(on.some((a) => a.art) && { art: true }),
			...(repoOff && { repoOff }),
			...(agents && { agents: agents.map((a) => a.id) }),
		};
		// One switched off is so while its runner is away too (FOX-178).
		if (!s) {
			const off = this.#paused.has(id);
			return { online: false, ...named, ...(off && { autoStart: false }) };
		}
		const problem =
			agent === undefined || !agents
				? undefined
				: one
					? one.problem
					: missingAgent(agent);
		const env = problem ? { ...s.env, claude: problem } : s.env;
		const quota = one ? one.quota : s.quota;
		return {
			online: true,
			...named,
			...(s.autoStart !== undefined && { autoStart: s.autoStart }),
			...(quota && { quota }),
			...(env && { env }),
		};
	}

	/** Online and not about to be shut down (FOX-262). */
	#staysUp(id: RunnerId): boolean {
		const c = this.#live.get(id);
		return c !== undefined && !c.shutdown && !c.update?.pausing;
	}

	/** It may get test jobs: it stays up and can sandbox them (FOX-316). */
	takesTests(id: RunnerId): boolean {
		return this.#staysUp(id) && !this.#live.get(id)?.env?.sandbox;
	}

	/** It may get test jobs and has a Claude cloud task to send them to (FOX-278, FOX-322). */
	sendsToCloud(id: RunnerId): boolean {
		return this.#staysUp(id) && this.#live.get(id)?.dailyCloud === true;
	}

	/**
	 * A runner as the scheduler and the start check judge it (FOX-56):
	 * runnerState with the gate and windows of the account (accountQuota,
	 * every runner's last report) and, offline but paired, since when.
	 */
	schedulingState(id: RunnerId, agent?: string): RunnerState {
		const s = this.runnerState(id, agent);
		if (!s.online)
			return this.#store.has(id)
				? { ...s, offSince: this.#offSince.get(id) ?? this.#startedAt }
				: s;
		const quota = accountQuota(
			s.quota,
			this.#accountReports(s.account),
			thresholdShares(this.#store.thresholdsOf(s.account)),
			this.#now(),
			this.#store.totalOf(s.account)?.usd,
		);
		return { ...s, ...(quota && { quota }) };
	}

	/**
	 * Every last report that still speaks for that account: runners not
	 * revoked whose account (last known, FOX-107) is the same; runners that
	 * reported none are one group (one account before FOX-107).
	 */
	#accountReports(account: string | undefined): (QuotaReport | undefined)[] {
		return this.#store.list().flatMap((r) => {
			const agents = this.#agentsOf(r.id);
			// FOX-177: each agent is a login of its own, with its own reports.
			if (agents)
				return agents
					.filter((a) => a.claude.account === account)
					.map((a) => a.quota);
			return this.#accountOf(r.id) === account
				? [this.#lastQuota.get(r.id)]
				: [];
		});
	}

	/**
	 * Asks runner `id` to check a reassign grant for `ticket` against its
	 * own paired devices (FOX-65: the hub has none). Resolves to undefined
	 * when it is good, else why not (offline, no answer in `ms` included).
	 */
	checkGrant(
		id: RunnerId,
		ticket: Ticket,
		grant: unknown,
		ms = 10_000,
	): Promise<string | undefined> {
		const s = this.#live.get(id);
		const name = this.nameOf(id);
		if (!s) return Promise.resolve(`${name} is offline`);
		const rid = crypto.randomUUID();
		return new Promise((resolve) => {
			const timer = setTimeout(
				() =>
					done(`${name} did not answer the signature check; try again later`),
				ms,
			);
			const done = (error: string | undefined) => {
				clearTimeout(timer);
				this.#grantChecks.delete(rid);
				resolve(error);
			};
			this.#grantChecks.set(rid, { id, done });
			// A blocker's pictures would take the frame past MAX_FRAME (FOX-176).
			send(s.peer, {
				t: "grant.check",
				rid,
				ticket: { ...withoutImages(ticket), images: ticket.images },
				grant,
			});
		});
	}

	/** A hub-originated frame (the scheduler's start, the daily test's). False without that runner. */
	toRunner(
		id: RunnerId,
		f:
			| StartTicketFrame
			| DailyTestFrame
			| WeeklyCheckFrame
			| CancelledTicketFrame
			| TestJobFrame
			| DeployJobFrame
			| DeployStateFrame,
	): boolean {
		const s = this.#live.get(id);
		if (!s) return false;
		send(s.peer, f);
		return true;
	}

	/** FOX-195: a draft of `session` left draft; the runner that has it looks. */
	planned(session: string) {
		for (const s of this.#live.values())
			send(s.peer, { t: "planned", session });
	}

	/** Returns the connection id the runner uses to reply to this browser. */
	browserConnected(peer: Peer): string {
		const conn = crypto.randomUUID();
		this.#browsers.set(conn, peer);
		send(peer, this.#status());
		return conn;
	}

	/** A command goes to its target runner; with nobody there, the browser is told why. */
	browserMessage(conn: string, raw: string) {
		const b = this.#browsers.get(conn);
		if (!b) return;
		const f = parseBrowserFrame(raw);
		if (f?.t === "ping") return send(b, { t: "pong" });
		if (!f) return;
		const kept = this.#keepsAgent(f.to, f.env);
		if (kept) return send(b, { t: "cmd.error", re: f.env.id, error: kept });
		const to = newChat(f.env)
			? this.#resolveChat(f.to ?? "auto", f.env.body)
			: this.#resolve(f.to ?? "auto");
		if (typeof to === "string")
			return send(b, { t: "cmd.error", re: f.env.id, error: to });
		const out: HubToRunnerFrame = { t: "cmd", conn, env: f.env };
		send(to.peer, out);
	}

	/**
	 * Why an `agent.delete` is refused here (FOX-177): tickets that ran
	 * with that agent and are not done or cancelled (their session and
	 * login are there). A session of it is the runner's to refuse.
	 */
	#keepsAgent(to: CmdTarget | undefined, env: { type: string; body: unknown }) {
		if (env.type !== "agent.delete" || !to || to === "auto") return;
		const agent = (env.body as { agent?: unknown } | null)?.agent;
		if (typeof agent !== "string") return;
		const ids = this.unfinishedOn?.(to, agent) ?? [];
		if (ids.length)
			return `Agent ${agent} has unfinished tickets (${ids.map(ticketRef).join(", ")}): finish or cancel them first`;
	}

	/** The connection a command goes to, or why there is none. */
	#resolve(to: CmdTarget): Conn | string {
		if (to === "auto") {
			const id = this.#pick();
			return id ? (this.#live.get(id) as Conn) : NO_RUNNER;
		}
		const s = this.#live.get(to);
		if (s) return s;
		return this.#live.size ? `${this.nameOf(to)} is offline` : NO_RUNNER;
	}

	/**
	 * Where a new chat goes (FOX-121): `auto` = the first online runner in
	 * the order that takes new chats, one that handles the cwd's repo
	 * first (FOX-149, FOX-167); one the owner turned chat off for is
	 * refused. Naming a runner that does not handle the repo is fine for
	 * a chat or planner (FOX-167: the owner chose it), not for Write with
	 * agent (FOX-131, as FOX-149 left it) or Triage (FOX-362).
	 */
	#resolveChat(to: CmdTarget, body: unknown): Conn | string {
		const b = body as {
			cwd?: unknown;
			deployScript?: unknown;
			triage?: unknown;
		} | null;
		const repo = repoOfCwd(b?.cwd, this.#repos());
		if (to === "auto") {
			const id = this.#chatPick(repo);
			if (id) return this.#live.get(id) as Conn;
			return this.#live.size ? NO_CHAT_RUNNER : NO_RUNNER;
		}
		if (this.#store.byId(to) && !this.#takesChat(to))
			return `${this.nameOf(to)} does not take new chats`;
		const agent = (body as { agent?: unknown } | null)?.agent;
		if (
			typeof agent === "string" &&
			this.#agentsOf(to)?.some((a) => a.id === agent) &&
			!agentSettingsOf(this.#store.agentSettings(), to, agent).chat
		)
			return `Agent ${agent} on ${this.nameOf(to)} does not take new chats`;
		if (
			(b?.deployScript === true || b?.triage === true) &&
			repo !== undefined &&
			!handlesRepo({ repoOff: this.#store.repoOff()[to] }, repo)
		)
			return repoOffText(this.nameOf(to), repo);
		return this.#resolve(to);
	}

	browserClosed(conn: string) {
		this.#browsers.delete(conn);
	}

	/** Tell every browser a ticket changed. */
	ticketChanged(id: number) {
		for (const b of this.#browsers.values()) send(b, { t: "tickets", id });
		this.onTicketChanged?.(id);
	}

	/** The repo list changed (FOX-128): every paired runner and browser is told. */
	reposChanged() {
		const f = this.#reposFrame();
		for (const c of this.#live.values()) send(c.peer, f);
		for (const b of this.#browsers.values()) send(b, { t: "repos" });
	}

	/** `list` is a new version of the shared device list; none = only the join requests changed. */
	devicesChanged(list?: DeviceList) {
		if (list)
			for (const c of this.#live.values()) send(c.peer, { t: "devices", list });
		for (const b of this.#browsers.values()) send(b, { t: "devices" });
	}

	/** Tell every browser a concept changed (FOX-138). */
	conceptsChanged() {
		for (const b of this.#browsers.values()) send(b, { t: "concepts" });
	}

	#reposFrame(): HubToRunnerFrame {
		return {
			t: "repos",
			repos: this.#repos().map((r) => ({ name: r.name, path: r.path })),
		};
	}

	#runnersChanged() {
		for (const b of this.#browsers.values()) send(b, { t: "runners" });
	}

	#status(): HubToBrowserFrame {
		const order = this.#store.order();
		const limits = this.#store.limits();
		const caps = this.#store.caps();
		const repoOff = this.#store.repoOff();
		const agentOrder = this.agentOrder();
		const pick = this.#chatPick();
		// As the hub judges them (the account's quota, FOX-56), so the page's
		// 開工 and 額度暫停 agree with the start check.
		const st = new Map(order.map((id) => [id, this.schedulingState(id)]));
		const state = (id: RunnerId): RunnerState =>
			st.get(id) ?? { online: false };
		const view = (r: {
			id: RunnerId;
			name: string;
			revokedAt?: string;
		}): RunnerView => {
			const limit = limits[r.id] ?? 1;
			const runnerCaps = caps[r.id] ?? { ...ALL_CAPS };
			const off = repoOff[r.id];
			if (r.revokedAt)
				return {
					id: r.id,
					name: r.name,
					online: false,
					revoked: true,
					limit,
					caps: runnerCaps,
					agents: [],
				};
			const c = this.#live.get(r.id);
			const s = state(r.id);
			const standby =
				c &&
				standbyFor(
					r.id,
					(id, agent) =>
						agent === undefined ? state(id) : this.schedulingState(id, agent),
					agentOrder,
					this.#now(),
					this.#graceMs,
				);
			const quota = c && withPastWindows(s.quota, c.quota);
			// Online: as it says now; offline: its last known login (FOX-105).
			const claude = c ? c.claude : this.#lastLogin.get(r.id);
			return {
				id: r.id,
				name: r.name,
				online: Boolean(c),
				...(c && { runnerPub: c.pub as string }),
				...(c?.autoStart !== undefined && { autoStart: c.autoStart }),
				...(quota && { quota }),
				...(c?.env && { env: c.env }),
				...(standby && { standby }),
				// Shown only: the page keeps 驗收 busy while it is listed (FOX-96).
				...(c?.accepting && { accepting: c.accepting }),
				...(c?.acceptQueued && { acceptQueued: c.acceptQueued }),
				...(c?.shutdown && { shutdown: c.shutdown }),
				...(c?.update && { update: c.update }),
				...(this.sendsToCloud(r.id) && { dailyCloud: true as const }),
				...(claude && { claude }),
				...(c?.install && { install: c.install }),
				...(c?.claudeVersion && { claudeVersion: c.claudeVersion }),
				limit,
				// FOX-177: tickets / chat on if one of its agents' is.
				caps: { ...runnerCaps, ...s.caps },
				agents: this.#agentViews(r.id),
				...(off && { repoOff: off }),
				...(c?.retentionDays !== undefined && {
					retentionDays: c.retentionDays,
				}),
			};
		};
		const all = this.#store.all();
		// The live ones first; revoked ones (names for old tickets) as room allows.
		const runners = [
			...all.filter((r) => !r.revokedAt),
			...all.filter((r) => r.revokedAt).reverse(),
		]
			.slice(0, MAX_RUNNERS)
			.map(view);
		// The page's parse refuses an order naming a runner the frame lacks (FOX-126).
		const listed = new Set(runners.map((r) => r.id));
		return {
			t: "runner",
			runners,
			...(pick && { pick }),
			order: order.filter((id) => listed.has(id)),
			agentOrder: this.#namedAgents().filter((a) => listed.has(a.runner)),
		};
	}

	/** Sends the status frame to every browser; `ifChanged`: only if it differs from the last one sent. */
	#broadcastStatus(ifChanged = false) {
		const s = this.#status();
		const key = statusKey(s);
		if (ifChanged && key === this.#lastStatus) return;
		this.#lastStatus = key;
		const json = JSON.stringify(s);
		for (const b of this.#browsers.values()) sendRaw(b, json);
	}
}

/** The gate the hub judged with `own`'s windows already past their reset (the page shows them as 0%). */
const withPastWindows = (
	judged: QuotaReport | undefined,
	own: QuotaReport | undefined,
): QuotaReport | undefined =>
	judged && own?.windows
		? { ...judged, windows: { ...own.windows, ...judged.windows } }
		: judged;

/**
 * The status frame as compared between periodic checks: a standby's
 * `offMs` grows with the clock, but the page counts it on from the frame
 * it has, so that alone is no change.
 */
function statusKey(s: HubToBrowserFrame): string {
	return JSON.stringify(s, (k, v) => (k === "offMs" ? undefined : v));
}

function send(peer: Peer, frame: HubToBrowserFrame | HubToRunnerFrame) {
	sendRaw(peer, JSON.stringify(frame));
}

function sendRaw(peer: Peer, data: string) {
	try {
		peer.send(data);
	} catch {
		// A dying socket; its close handler cleans up.
	}
}
