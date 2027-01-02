import {
	type ConflictAuthorization,
	signAuthorization,
	signConflictAuthorization,
	type TicketAuthorization,
} from "./authorization.ts";
import { handlesRepo, type RunnerLimits } from "./capacity.ts";
import type { DeviceList } from "./device-list.ts";
import { type Envelope, signEnvelope, Verifier } from "./envelope.ts";
import {
	type AgentRef,
	type CmdTarget,
	MAX_FRAME,
	parseHubToBrowserFrame,
	RELAY_SLACK,
	type RunnerView,
} from "./frames.ts";
import { importPublicKey, keyId, type SigningKey } from "./keys.ts";
import { PAIR_TIMEOUT_MS, pairCode } from "./pair.ts";
import type {
	CommandBodies,
	CommandType,
	PairingCommand,
	RunnerBodies,
} from "./protocol.ts";
import { type Repo, repoOfCwd } from "./repos.ts";
import type { RunnerId } from "./runner-id.ts";
import type { Ticket } from "./tickets.ts";

export type RunnerMsg = {
	[K in keyof RunnerBodies]: Envelope<K, RunnerBodies[K]>;
}[keyof RunnerBodies];

export type Ack = RunnerBodies["ack"];

export interface DeviceStatus {
	/** Some runner is online at the hub. */
	online: boolean;
	/** Every runner the hub knows, as it last said (FOX-106). */
	runners: RunnerView[];
	/** Runners whose key the hub reports differs from the one pinned for them. */
	mismatch: RunnerId[];
	/** The owner's runner order, as the hub last said. */
	order: RunnerId[];
	/** The owner's agent order, as the hub last said (FOX-178). */
	agentOrder: Required<AgentRef>[];
	/** The hub's pick for a new session. */
	pick?: RunnerId;
}

/**
 * A runner key this page trusts (FOX-106): pinned at pairing, or on first
 * sight. It speaks for the runner with that id, or (a runner that got a
 * new key, hence a new id) the one with that name.
 */
export interface RunnerPin {
	id: RunnerId;
	name?: string;
	pub: string;
	/** `pairing`: the owner compared its code. Not set: saved before this was noted. */
	via?: "pairing" | "hub";
}

export interface DeviceConnOptions {
	/** The pins changed (first sight, pairing, trust, a rename): persist them. */
	onPins?: (pins: RunnerPin[]) => void;
}

function verifierFor(pub: string) {
	return new Verifier({
		lookup: async (kid) =>
			kid === (await keyId(pub)) ? importPublicKey(pub) : undefined,
	});
}

/**
 * The browser side of the protocol, independent of the socket: feed it hub
 * frames with `receive`, give it a sender with `attach`. Used by the web UI
 * (native WebSocket) and by tests (ws).
 *
 * Every runner is handled alike (FOX-106). Runner messages count only if
 * signed by the key pinned for that runner: pinned when this page pairs
 * with it (the pair reply is checked against the key the code was computed
 * from; a hub that swapped keys produced a different code), else the first
 * time the hub reports it (a runner whose devices.json was copied). A
 * pin speaks for the runner with its id, or else the one with its name;
 * a different key reported for that runner later is a mismatch (its
 * messages dropped, commands to it refused) until trust() or a new
 * pairing. Each message counts as from the runner whose key verified it;
 * a session belongs to the runner that first named it, and its commands
 * go there.
 */
export class DeviceConn {
	readonly key: SigningKey;
	/** Every runner as the hub last said (none while the socket is down). */
	runners: RunnerView[] = [];
	/** The owner's runner order, as the hub last said. */
	order: RunnerId[] = [];
	/** The owner's agent order, as the hub last said (FOX-178). */
	agentOrder: Required<AgentRef>[] = [];
	/** Runner messages dropped for a bad or missing signature. */
	rejected = 0;
	#pins: RunnerPin[] = [];
	/** Each pinned key's kid and verifier, by key. */
	readonly #keys = new Map<string, { kid: string; verifier: Verifier }>();
	/** Settles once every pinned key's kid is known. */
	#ready: Promise<void> = Promise.resolve();
	#received: Promise<void> = Promise.resolve();
	#send?: (data: string) => void;
	/** See HubToBrowserFrame runner.pick. */
	#pick?: RunnerId;
	/** The hub's repo list (the page sets it), for a new session's repo (FOX-149). */
	repos: readonly Repo[] = [];
	/** The pairing in progress: which runner, and the key its code was computed from. */
	#pairing?: { runner: RunnerId; pub: string };
	readonly #onPins?: (pins: RunnerPin[]) => void;
	/** Session id → the runner it is on (the first runner that named it). */
	readonly #sessionRunner = new Map<string, RunnerId>();
	readonly #listeners = new Set<(m: RunnerMsg, from: RunnerId) => void>();
	readonly #statusListeners = new Set<(s: DeviceStatus) => void>();
	readonly #ticketListeners = new Set<(id: number) => void>();
	readonly #runnersListeners = new Set<() => void>();
	readonly #reposListeners = new Set<() => void>();
	readonly #missedListeners = new Set<() => void>();
	readonly #devicesListeners = new Set<() => void>();
	readonly #conceptsListeners = new Set<() => void>();
	/** Pending commands by envelope id: who may answer, and the settle. */
	readonly #acks = new Map<
		string,
		{ to: CmdTarget | undefined; settle: (a: Ack) => void }
	>();

	constructor(
		key: SigningKey,
		pins: RunnerPin[] = [],
		o: DeviceConnOptions = {},
	) {
		this.key = key;
		this.#onPins = o.onPins;
		this.#pins = pins.map((p) => ({ ...p }));
		this.#learnKeys();
	}

	get status(): DeviceStatus {
		return {
			online: this.anyOnline,
			runners: this.runners,
			mismatch: this.runners
				.filter((r) => this.keyMismatch(r.id))
				.map((r) => r.id),
			order: this.order,
			agentOrder: this.agentOrder,
			...(this.#pick && { pick: this.#pick }),
		};
	}

	/** The keys this page trusts (persist them). */
	get pins(): RunnerPin[] {
		return this.#pins.map((p) => ({ ...p }));
	}

	/** That runner as the hub last said. */
	runner(id: RunnerId): RunnerView | undefined {
		return this.runners.find((r) => r.id === id);
	}

	/** Its name for the page: 「Lab」, 「Lab (revoked)」, or the id of one the hub does not list. */
	nameOf(id: RunnerId): string {
		const r = this.runner(id);
		if (!r) return id;
		return r.revoked ? `${r.name} (revoked)` : r.name;
	}

	/**
	 * A runner's text for the owner with each runner id it names in
	 * parentheses, `(id)`, turned into that runner's name (FOX-129, the hub's
	 * `Relay.named` for ack errors, which the hub cannot rewrite); a
	 * parenthesis naming no listed runner stays as it is.
	 */
	named(text: string): string {
		return text.replace(/\(([^()\s]+)\)/g, (m, id: string) =>
			this.runner(id) ? `(${this.nameOf(id)})` : m,
		);
	}

	isOnline(id: RunnerId): boolean {
		return this.runner(id)?.online === true;
	}

	/** Any runner online. */
	get anyOnline(): boolean {
		return this.runners.some((r) => r.online);
	}

	/** Tickets each runner may run at once, as the hub last said (#54). */
	get limits(): RunnerLimits {
		return Object.fromEntries(this.runners.map((r) => [r.id, r.limit]));
	}

	/** Set (or replace, after a reconnect) the function that writes to the hub socket. */
	attach(send: ((data: string) => void) | undefined) {
		this.#send = send;
		if (!send) {
			this.runners = this.runners.map((r) => ({
				id: r.id,
				name: r.name,
				online: false,
				limit: r.limit,
				agents: r.agents,
				caps: r.caps,
				...(r.repoOff && { repoOff: r.repoOff }),
				...(r.revoked && { revoked: true }),
			}));
			this.#pick = undefined;
			this.#statusChanged();
		}
	}

	/** The pin that speaks for runner `r`: its id's, else its name's (not another listed runner's). */
	#pinFor(r: Pick<RunnerView, "id" | "name">): RunnerPin | undefined {
		const byId = this.#pins.find((p) => p.id === r.id);
		if (byId) return byId;
		return this.#pins.find(
			(p) =>
				p.name === r.name &&
				!this.runners.some((o) => o.id === p.id && !o.revoked),
		);
	}

	/** The key the hub reports for runner `id` differs from the one pinned for it. */
	keyMismatch(id: RunnerId): boolean {
		const r = this.runner(id);
		const pin = r && this.#pinFor(r);
		return Boolean(r?.runnerPub && pin && pin.pub !== r.runnerPub);
	}

	/** A key is pinned for runner `id` and the hub reports that one: its answers count. */
	trusted(id: RunnerId): boolean {
		const r = this.runner(id);
		const pin = r && this.#pinFor(r);
		return Boolean(r?.runnerPub && pin && pin.pub === r.runnerPub);
	}

	/** The key pinned for runner `id`, whatever the hub reports now; none = never paired here. */
	pinnedKey(id: RunnerId): string | undefined {
		const r = this.runner(id);
		return r && this.#pinFor(r)?.pub;
	}

	/** Online and its answers count: commands may go to it. */
	usable(id: RunnerId): boolean {
		return this.isOnline(id) && this.trusted(id);
	}

	/** Usable, and its key came from pairing with it here, not from the hub. */
	paired(id: RunnerId): boolean {
		return this.usable(id) && this.#via(id) === "pairing";
	}

	/** `paired`, or a key saved before pins noted where they came from. */
	maybePaired(id: RunnerId): boolean {
		return this.usable(id) && this.#via(id) !== "hub";
	}

	#via(id: RunnerId) {
		const r = this.runner(id);
		return r && this.#pinFor(r)?.via;
	}

	/** Pins `pub` for runner `r`, in place of the pin that spoke for it. */
	#pin(r: Pick<RunnerView, "id" | "name">, pub: string, via: RunnerPin["via"]) {
		const old = this.#pinFor(r);
		this.#pins = [
			...this.#pins.filter((p) => p !== old && p.id !== r.id),
			{ id: r.id, name: r.name, pub, via },
		];
		this.#learnKeys();
		this.#onPins?.(this.pins);
	}

	/** Works out every pinned key's kid; `receive` waits for it (a bad key is dropped). */
	#learnKeys() {
		const todo = this.#pins.filter((p) => !this.#keys.has(p.pub));
		if (!todo.length) return;
		this.#ready = Promise.all([
			this.#ready,
			...todo.map((p) =>
				keyId(p.pub)
					.then((kid) => {
						this.#keys.set(p.pub, { kid, verifier: verifierFor(p.pub) });
					})
					.catch(() => {
						this.#pins = this.#pins.filter((q) => q.pub !== p.pub);
					}),
			),
		]).then(() => {});
	}

	/** Trust the key the hub reports now for runner `id`, in place of the pinned one. */
	async trust(id: RunnerId) {
		const r = this.runner(id);
		if (!r?.runnerPub) throw new Error(`${this.nameOf(id)} is offline`);
		this.#pin(r, r.runnerPub, "hub");
		await this.#ready;
		this.#statusChanged();
	}

	/** The hub's pick for a new session (first runner online in the order that takes new chats). */
	get pick(): RunnerId | undefined {
		return this.#pick;
	}

	/** The runner a session is on, once a runner named it. */
	runnerOf(sessionId: string): RunnerId | undefined {
		return this.#sessionRunner.get(sessionId);
	}

	/** Note which runner named which sessions. Sessions never move: the first one wins. */
	#learn(from: RunnerId, m: RunnerMsg) {
		const note = (id: unknown) => {
			if (typeof id === "string" && !this.#sessionRunner.has(id))
				this.#sessionRunner.set(id, from);
		};
		const b = m.body as Record<string, unknown>;
		note(b.sessionId);
		if (m.type !== "ack" || !b.ok) return;
		const r = b.result as Record<string, unknown> | undefined;
		note(r?.sessionId);
		if (Array.isArray(r?.sessions))
			for (const s of r.sessions as { sessionId?: unknown }[])
				note(s?.sessionId);
	}

	#statusChanged() {
		const s = this.status;
		for (const l of this.#statusListeners) l(s);
	}

	async receive(raw: string) {
		const f = parseHubToBrowserFrame(raw);
		if (!f || f.t === "pong") return;
		if (f.t === "runner") {
			this.runners = f.runners;
			this.order = f.order;
			this.agentOrder = f.agentOrder;
			this.#pick = f.pick;
			let pinsChanged = false;
			for (const r of f.runners) {
				if (!r.runnerPub) continue;
				const pin = this.#pinFor(r);
				// First sight: pin it.
				if (!pin) this.#pin(r, r.runnerPub, "hub");
				// The same key under its new name (a rename), or its old
				// record's pin taken over by id: keep it current.
				else if (
					pin.pub === r.runnerPub &&
					(pin.id !== r.id || pin.name !== r.name)
				) {
					pin.id = r.id;
					pin.name = r.name;
					pinsChanged = true;
				}
			}
			if (pinsChanged) this.#onPins?.(this.pins);
			await this.#ready;
			return this.#statusChanged();
		}
		if (f.t === "cmd.error") {
			this.#acks.get(f.re)?.settle({ re: f.re, ok: false, error: f.error });
			return;
		}
		if (f.t === "tickets") {
			for (const l of this.#ticketListeners) l(f.id);
			return;
		}
		if (f.t === "runners") {
			for (const l of this.#runnersListeners) l();
			return;
		}
		if (f.t === "repos") {
			for (const l of this.#reposListeners) l();
			return;
		}
		if (f.t === "devices") {
			for (const l of this.#devicesListeners) l();
			return;
		}
		if (f.t === "concepts") {
			for (const l of this.#conceptsListeners) l();
			return;
		}
		// Signature checks can finish out of order, and a later state must win.
		const done = this.#received.then(() =>
			this.#fromRunner(f.env as RunnerMsg),
		);
		this.#received = done.catch(() => {});
		return done;
	}

	async #fromRunner(env: RunnerMsg) {
		await this.#ready;
		let from: RunnerId | undefined;
		let ok = false;
		if (env.type === "pair.ok" || env.type === "pair.error") {
			// Only the runner being paired, by the key its code was made from.
			const p = this.#pairing;
			from = p?.runner;
			ok = Boolean(p) && (await verifierFor(p?.pub as string).verify(env)).ok;
		} else {
			const r = this.runners.find(
				(r) =>
					r.runnerPub &&
					this.trusted(r.id) &&
					this.#keys.get(r.runnerPub)?.kid === env.from,
			);
			const k = r?.runnerPub && this.#keys.get(r.runnerPub);
			if (r && k) {
				from = r.id;
				const v = await k.verifier.verify(env);
				ok = v.ok;
				// Held back while the page was suspended: too old to take its word.
				if (!v.ok && v.reason === "stale" && env.type === "session.state")
					for (const l of this.#missedListeners) l();
			}
		}
		if (!ok || from === undefined) {
			this.rejected++;
			return;
		}
		if (env.type === "ack") {
			// Only the runner the command went to answers it (#44).
			const p = this.#acks.get(env.body.re);
			if (p && !answers(p.to, from)) {
				this.rejected++;
				return;
			}
			this.#learn(from, env);
			p?.settle(env.body);
		} else this.#learn(from, env);
		for (const l of this.#listeners) l(env, from);
	}

	/** Listen to verified runner messages; `from` = the runner whose key signed it. */
	on(l: (m: RunnerMsg, from: RunnerId) => void): () => void {
		this.#listeners.add(l);
		return () => this.#listeners.delete(l);
	}

	/** The hub says a ticket changed (unsigned: a hint to reload it over HTTP). */
	onTicket(l: (id: number) => void): () => void {
		this.#ticketListeners.add(l);
		return () => this.#ticketListeners.delete(l);
	}

	/** The hub's pending / paired runner list changed (a hint to reload it). */
	onRunners(l: () => void): () => void {
		this.#runnersListeners.add(l);
		return () => this.#runnersListeners.delete(l);
	}

	/** A session changed, but the message came too late to be trusted (a hint to read the list). */
	onMissedState(l: () => void): () => void {
		this.#missedListeners.add(l);
		return () => this.#missedListeners.delete(l);
	}

	/** The hub's repo list changed (FOX-128; a hint to reload it). */
	onRepos(l: () => void): () => void {
		this.#reposListeners.add(l);
		return () => this.#reposListeners.delete(l);
	}

	/** The shared device list or its join requests changed (a hint to reload them). */
	onDevices(l: () => void): () => void {
		this.#devicesListeners.add(l);
		return () => this.#devicesListeners.delete(l);
	}

	/** A concept changed (FOX-138; a hint to reload them). */
	onConcepts(l: () => void): () => void {
		this.#conceptsListeners.add(l);
		return () => this.#conceptsListeners.delete(l);
	}

	onStatus(l: (s: DeviceStatus) => void): () => void {
		this.#statusListeners.add(l);
		return () => this.#statusListeners.delete(l);
	}

	/** Resolves once the hub reports runner `id` online (none given: any runner). */
	waitOnline(id?: RunnerId): Promise<void> {
		const up = () => (id ? this.isOnline(id) : this.anyOnline);
		if (up()) return Promise.resolve();
		return new Promise((resolve) => {
			const off = this.onStatus(() => {
				if (!up()) return;
				off();
				resolve();
			});
		});
	}

	/** Next runner message matching `pred`; rejects once `signal` aborts. */
	next(
		pred: (m: RunnerMsg) => boolean,
		timeoutMs = 30_000,
		signal?: AbortSignal,
	): Promise<RunnerMsg> {
		return new Promise((resolve, reject) => {
			const stop = () => {
				clearTimeout(t);
				off();
				signal?.removeEventListener("abort", aborted);
			};
			const aborted = () => {
				stop();
				reject(signal?.reason);
			};
			const t = setTimeout(() => {
				stop();
				reject(new Error("timed out waiting for runner message"));
			}, timeoutMs);
			unrefTimer(t);
			const off = this.on((m) => {
				if (!pred(m)) return;
				stop();
				resolve(m);
			});
			signal?.addEventListener("abort", aborted);
		});
	}

	/**
	 * Sends a pairing request to `runner` (FOX-59: any runner pairs alike).
	 * Returns the code to type on that runner's machine and a promise that
	 * settles when it answers; on success its key is pinned and returned.
	 * Aborting `signal` takes the request back and rejects the promise.
	 */
	async pair(
		name: string,
		runner: RunnerId,
		signal?: AbortSignal,
		list?: DeviceList,
	): Promise<{ code: string; done: Promise<string> }> {
		const r = this.runner(runner);
		const offered = r?.runnerPub;
		if (!r?.online || !offered) throw new Error("runner offline");
		if (!this.#send) throw new Error("not connected");
		const code = await pairCode(this.key.pub, offered);
		const env = await signEnvelope(this.key, "pair.request", {
			pub: this.key.pub,
			name,
			...(list && { list }),
		});
		signal?.throwIfAborted();
		const reply = this.next(
			(m) => m.type === "pair.ok" || m.type === "pair.error",
			PAIR_TIMEOUT_MS,
			signal,
		);
		this.#pairing = { runner, pub: offered };
		this.#send(JSON.stringify({ t: "cmd", env, to: runner }));
		const done = reply
			.then(async (m) => {
				if (m.type !== "pair.ok")
					throw new Error((m.body as { reason: string }).reason);
				this.#pin(r, offered, "pairing");
				await this.#ready;
				this.#statusChanged();
				return offered;
			})
			.finally(() => {
				if (signal?.aborted) void this.#cancelPair(runner);
				if (this.#pairing?.pub === offered) this.#pairing = undefined;
			});
		return { code, done };
	}

	async #cancelPair(runner: RunnerId) {
		const env = await signEnvelope(this.key, "pair.cancel", {});
		this.#send?.(JSON.stringify({ t: "cmd", env, to: runner }));
	}

	/**
	 * Signs a start authorization for `t` as shown to the owner: its spec,
	 * its overrule notes (pass `notes` to sign the ones about to be set), and
	 * an optional note for the manager. Sent to the hub with the move to ready,
	 * or (with `runner`) as the owner's reassign to that runner (FOX-65).
	 */
	authorize(
		t: Ticket,
		opts: {
			notes?: Record<string, string>;
			prompt?: string;
			runner?: RunnerId;
		} = {},
	): Promise<TicketAuthorization> {
		return signAuthorization(this.key, t, opts);
	}

	/** Signs the conflict grant for a 驗收 of `t` as it is now (see TicketAccept). */
	conflictGrant(t: Ticket): Promise<ConflictAuthorization> {
		return signConflictAuthorization(this.key, t);
	}

	/**
	 * 驗收 of `t`, with a fresh conflict grant (every press signs one, also
	 * a press that only re-runs a failed deploy).
	 */
	async accept(t: Ticket): Promise<unknown> {
		// Nothing handed in (old ticket): the runner says why, no grant.
		// The runner it ran on finishes it (FOX-68); none recorded = the
		// first in the owner's order (FOX-106).
		return this.request(
			"ticket.accept",
			{
				ticket: t.id,
				...(t.delivery && { conflictAuth: await this.conflictGrant(t) }),
			},
			t.ranOn ?? this.order[0] ?? "auto",
		);
	}

	/**
	 * Where a command goes when the caller names no runner: a new session
	 * (not a ticket's) to the first runner online in the owner's order, a
	 * session's commands to the runner it is on, anything else to the
	 * hub's pick (no target: the hub's order, FOX-59).
	 */
	#target<K extends CommandType>(
		type: K,
		body: CommandBodies[K],
	): { to: CmdTarget | undefined; body: CommandBodies[K] } {
		const b = body as { ticket?: unknown; sessionId?: unknown; cwd?: unknown };
		if (type === "session.create" && !b.ticket) {
			const pick = this.chatRunner(b.cwd);
			return pick
				? { to: pick, body: { ...body, runner: pick } }
				: { to: "auto", body };
		}
		return {
			to:
				typeof b.sessionId === "string"
					? this.#sessionRunner.get(b.sessionId)
					: undefined,
			body,
		};
	}

	/**
	 * The runner a new chat with this cwd goes to (none online: undefined).
	 * One that handles the cwd's repo first (FOX-149); none: any (FOX-167,
	 * the repo setting only steers the pick). The hub's pick first, signed
	 * into the body so no hub can start it on two runners; one whose key
	 * the page does not trust would take a session whose answers are
	 * dropped: the next usable one in the order then.
	 */
	chatRunner(cwd?: unknown): RunnerId | undefined {
		const repo = repoOfCwd(cwd, this.repos);
		const fits = (id: RunnerId) => {
			const r = this.runner(id);
			return repo === undefined || !r || handlesRepo(r, repo);
		};
		const hub = this.#pick && this.usable(this.#pick) ? this.#pick : undefined;
		const chat = (id: RunnerId) =>
			this.usable(id) && this.runner(id)?.caps.chat !== false;
		return (
			(hub && fits(hub)
				? hub
				: this.order.find((id) => chat(id) && fits(id))) ??
			hub ??
			this.order.find(chat)
		);
	}

	/**
	 * A new chat bound to a runner but naming no agent goes to that
	 * runner's first agent with chat on (FOX-177: the runner does not know
	 * the owner's switches, the hub's frame does).
	 */
	#withAgent<K extends CommandType>(
		type: K,
		t: { to: CmdTarget | undefined; body: CommandBodies[K] },
	): { to: CmdTarget | undefined; body: CommandBodies[K] } {
		const b = t.body as { ticket?: unknown; agent?: unknown };
		if (type !== "session.create" || b.ticket || b.agent) return t;
		if (!t.to || t.to === "auto") return t;
		const agent = this.runner(t.to)?.agents.find((a) => a.caps.chat);
		return agent ? { ...t, body: { ...t.body, agent: agent.id } } : t;
	}

	/** Sends a signed command and waits for its ack. `to`: see #target (absent = it picks). */
	async command<K extends Exclude<CommandType, PairingCommand>>(
		type: K,
		body: CommandBodies[K],
		timeoutMs = 30_000,
		target?: CmdTarget,
	): Promise<Ack> {
		const t = this.#withAgent(
			type,
			target ? { to: target, body } : this.#target(type, body),
		);
		const to = t.to;
		const env = await signEnvelope(this.key, type, t.body);
		// Refused before anything waits: no timer is left to fire.
		const send = this.#send;
		if (!send) throw new Error("not connected");
		// Its answer would be dropped unverified: say so now, not in 30s.
		if (to && to !== "auto" && this.isOnline(to) && !this.trusted(to))
			return {
				re: env.id,
				ok: false,
				error: `The key of ${this.nameOf(to)} differs from the one remembered; not sending to it`,
			};
		const frame = JSON.stringify({ t: "cmd", env, ...(to && { to }) });
		// The hub drops a bigger frame unanswered; say so instead of timing out.
		if (frame.length > MAX_FRAME - RELAY_SLACK)
			throw Object.assign(
				new Error("Message too large to send (over the frame limit)"),
				{
					code: "too-large",
				},
			);
		let settle!: (a: Ack) => void;
		const ack = new Promise<Ack>((resolve) => {
			settle = resolve;
		});
		// Register before sending: the ack can arrive before send returns.
		this.#acks.set(env.id, { to, settle });
		const timer = new Promise<never>((_, reject) => {
			const stop = this.timer(type, timeoutMs, () =>
				reject(new NoAnswer(`no answer to ${type}`)),
			);
			void ack.then(stop);
		});
		try {
			send(frame);
			return await Promise.race([ack, timer]);
		} finally {
			this.#acks.delete(env.id);
		}
	}

	/** Starts the time a command may wait for its answer; returns what stops it. */
	protected timer(_type: CommandType, ms: number, late: () => void) {
		const t = setTimeout(late, ms);
		unrefTimer(t);
		return () => clearTimeout(t);
	}

	/** command() that throws on a refused ack and returns its result. */
	async request<T, K extends Exclude<CommandType, PairingCommand>>(
		type: K,
		body: CommandBodies[K],
		to?: CmdTarget,
		timeoutMs?: number,
	): Promise<T> {
		const a = await this.command(type, body, timeoutMs, to);
		if (!a.ok) throw new Error(this.named(a.error ?? `${type} failed`));
		return a.result as T;
	}

	/**
	 * request() for a read, which is safe to ask again (FOX-259): it throws
	 * ReadCutOff as soon as runner `to` goes offline or the hub socket is
	 * down, instead of waiting out its time for an answer that cannot come.
	 */
	async read<T, K extends ReadType>(
		type: K,
		body: CommandBodies[K],
		to: RunnerId,
		timeoutMs?: number,
	): Promise<T> {
		const cut = Promise.withResolvers<never>();
		const off = this.onStatus(() => {
			if (!this.isOnline(to)) cut.reject(new ReadCutOff(`${type} cut off`));
		});
		try {
			return await Promise.race([
				this.request<T, K>(type, body, to, timeoutMs),
				cut.promise,
			]);
		} finally {
			off();
		}
	}
}

const READS = [
	"session.list",
	"session.history",
	"repo.lore",
	"repo.read",
	"runner.devices",
	"repo.gallery",
] as const;

/** The commands `DeviceConn.read` takes. */
export type ReadType = (typeof READS)[number];

export const isRead = (type: CommandType): type is ReadType =>
	(READS as readonly CommandType[]).includes(type);

/** Why `DeviceConn.read` gave up: its answer can no longer come. */
export class ReadCutOff extends Error {}

/** A command's answer did not come in time. */
export class NoAnswer extends Error {
	readonly code = "timeout";
}

/** May a message from runner `from` answer a command sent `to` (none: the hub's pick)? */
function answers(to: CmdTarget | undefined, from: RunnerId): boolean {
	return to === undefined || to === "auto" || to === from;
}

function unrefTimer(t: unknown) {
	(t as { unref?: () => void }).unref?.();
}
