import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	type AccountThresholds,
	type AccountTotal,
	type AgentCaps,
	type AgentRef,
	ALL_CAPS,
	DEFAULT_RUNNER_LIMIT,
	DEFAULT_STOP_THRESHOLDS,
	isAgentId,
	isAgentOrder,
	isRunnerCapsPatch,
	isRunnerId,
	isRunnerLimit,
	isRunnerLimits,
	isRunnerOrder,
	isStopThresholds,
	isUsd,
	RUNNER_CAPS,
	RUNNER_LIMIT_MAX,
	RUNNER_LIMIT_MIN,
	type RunnerCaps,
	type RunnerId,
	type RunnerLimits,
	STOP_THRESHOLD_MAX,
	STOP_THRESHOLD_MIN,
	type StopThresholds,
	USD_MAX,
} from "@fox/shared";
import { type AccountUse, measuredTotal, NO_USE } from "./account-use.ts";

/**
 * One approved runner (FOX-106): a pairing record is a runner of its own,
 * with its own id, name, place in the order and limit.
 */
export interface PairedRunner {
	/** Its runner id: what tickets (ranOn), the order and limits name. */
	id: RunnerId;
	/** Raw P-256 public key, base64url (runner-key.json's public half). */
	pub: string;
	/** Unique among the runners not revoked; the owner's. */
	name: string;
	approvedAt: string;
}

/** A record as kept: a revoked one stays so its tickets can still name it. */
export interface RunnerRecord extends PairedRunner {
	revokedAt?: string;
}

export class RunnerError extends Error {}

const MAX_NAME = 64;

/** The runner id of a key: stable for that key. */
export const runnerIdOf = (pub: string): RunnerId =>
	createHash("sha256").update(pub).digest("hex").slice(0, 12);

/** `name`, or `name-2`, `name-3`… : the first `taken` does not have. */
export function freeName(name: string, taken: (n: string) => boolean): string {
	const base = name.slice(0, MAX_NAME - 4);
	if (!taken(name)) return name;
	for (let i = 2; ; i++) {
		const n = `${base}-${i}`;
		if (!taken(n)) return n;
	}
}

/**
 * The hub's runner pairing table, in the hub's SQLite file (its own
 * connection; WAL lets it sit next to TicketStore's). Only approved keys
 * are stored; pending runners live in the relay's memory. A revoked record
 * is kept (marked) so its tickets can still show its name; approving its
 * key again brings it back with the same id.
 */
export class RunnerStore {
	readonly #db: DatabaseSync;
	readonly #now: () => string;
	/** Read once, then kept (the scheduler and every status frame read them). */
	#order?: RunnerId[];
	#agentOrder?: Required<AgentRef>[];
	#limits?: RunnerLimits;
	#testLimits?: RunnerLimits;
	#caps?: Record<RunnerId, RunnerCaps>;
	#repoOff?: Record<RunnerId, string[]>;
	#agents?: Record<RunnerId, Record<string, AgentCaps>>;

	constructor(path: string, now = () => new Date().toISOString()) {
		if (path !== ":memory:") {
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			chmodSync(dirname(path), 0o700);
		}
		this.#db = new DatabaseSync(path);
		this.#now = now;
		this.#db.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE IF NOT EXISTS runners (
				id TEXT PRIMARY KEY,
				pub TEXT NOT NULL UNIQUE,
				name TEXT NOT NULL,
				approved_at TEXT NOT NULL,
				revoked_at TEXT
			);
			CREATE TABLE IF NOT EXISTS runner_order (
				pos INTEGER PRIMARY KEY,
				id TEXT NOT NULL UNIQUE
			);
			CREATE TABLE IF NOT EXISTS agent_order (
				pos INTEGER PRIMARY KEY,
				runner TEXT NOT NULL,
				agent TEXT NOT NULL,
				UNIQUE (runner, agent)
			);
			CREATE TABLE IF NOT EXISTS runner_limits (
				id TEXT PRIMARY KEY,
				max INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS runner_test_limits (
				id TEXT PRIMARY KEY,
				max INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS runner_caps (
				id TEXT NOT NULL,
				cap TEXT NOT NULL,
				enabled INTEGER NOT NULL,
				PRIMARY KEY (id, cap)
			);
			CREATE TABLE IF NOT EXISTS runner_repo_off (
				id TEXT NOT NULL,
				repo TEXT NOT NULL,
				PRIMARY KEY (id, repo)
			);
			CREATE TABLE IF NOT EXISTS account_thresholds (
				account TEXT PRIMARY KEY,
				five_hour INTEGER NOT NULL,
				seven_day INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS account_totals (
				account TEXT PRIMARY KEY,
				usd REAL NOT NULL
			);
			CREATE TABLE IF NOT EXISTS account_use (
				account TEXT PRIMARY KEY,
				doc TEXT NOT NULL
			);
			${AGENT_SETTINGS_TABLE}
		`);
	}

	close() {
		this.#db.close();
	}

	/** Every runner not revoked, oldest approval first. */
	list(): PairedRunner[] {
		return this.all()
			.filter((r) => !r.revokedAt)
			.map(({ revokedAt: _, ...r }) => r);
	}

	/** Every record, revoked ones included. */
	all(): RunnerRecord[] {
		return this.#db
			.prepare(
				"SELECT id, pub, name, approved_at, revoked_at FROM runners ORDER BY approved_at, id",
			)
			.all()
			.map(row);
	}

	/** The runner with that key, unless revoked. */
	get(pub: string): PairedRunner | undefined {
		return this.list().find((r) => r.pub === pub);
	}

	/** The record with that id, revoked or not. */
	byId(id: RunnerId): RunnerRecord | undefined {
		return this.all().find((r) => r.id === id);
	}

	/** A runner not revoked has that id. */
	has(id: RunnerId): boolean {
		return this.list().some((r) => r.id === id);
	}

	/** `hint` as a name no runner has yet, nor `taken` (「Lab-2」 when Lab is taken). */
	freeName(hint: string, taken: readonly string[] = []): string {
		const names = new Set([...this.list().map((r) => r.name), ...taken]);
		return freeName(hint.trim().slice(0, MAX_NAME), (n) => names.has(n));
	}

	#name(name: unknown, self?: RunnerId): string {
		const n = typeof name === "string" ? name.trim() : "";
		if (!n || n.length > MAX_NAME)
			throw new RunnerError(`Name is 1–${MAX_NAME} characters`);
		if (this.list().some((r) => r.name === n && r.id !== self))
			throw new RunnerError(`A runner named "${n}" already exists`);
		return n;
	}

	/**
	 * Records an approved key as a runner (callers check it is pending).
	 * `id`: its runner id (tests name one; default: the key's old record's,
	 * so a key revoked before comes back with its old id, else derived
	 * from the key).
	 */
	add(pub: string, name: unknown, id?: RunnerId): PairedRunner {
		const old = this.all().find((r) => r.pub === pub);
		const rid = id ?? old?.id ?? runnerIdOf(pub);
		if (!isRunnerId(rid)) throw new RunnerError("bad runner id");
		const r: PairedRunner = {
			id: rid,
			pub,
			name: this.#name(name, rid),
			approvedAt: this.#now(),
		};
		this.#db
			.prepare(
				"INSERT OR REPLACE INTO runners (id, pub, name, approved_at, revoked_at) VALUES (?, ?, ?, ?, NULL)",
			)
			.run(r.id, r.pub, r.name, r.approvedAt);
		this.#order = undefined;
		this.#limits = undefined;
		this.#testLimits = undefined;
		this.#caps = undefined;
		this.#repoOff = undefined;
		return r;
	}

	/**
	 * Runs `write` in one transaction: if it throws, nothing it wrote stays.
	 * Inside another `atomic` it is part of that one.
	 */
	atomic(write: () => void): void {
		if (this.#db.isTransaction) {
			write();
			return;
		}
		this.#db.exec("BEGIN");
		try {
			write();
			this.#db.exec("COMMIT");
		} catch (e) {
			this.#db.exec("ROLLBACK");
			// The setters read their value back, so these may hold what was undone.
			this.#limits = undefined;
			this.#testLimits = undefined;
			this.#repoOff = undefined;
			throw e;
		}
	}

	/** The owner renamed a runner (unique among those not revoked). */
	rename(id: RunnerId, name: unknown): PairedRunner {
		const r = this.list().find((x) => x.id === id);
		if (!r) throw new RunnerError("no such runner");
		const n = this.#name(name, id);
		this.#db.prepare("UPDATE runners SET name = ? WHERE id = ?").run(n, id);
		return { ...r, name: n };
	}

	/**
	 * The owner's runner order (FOX-44): a new session goes to the first one
	 * online, and the scheduler hands tickets out by it (#46). Every runner
	 * not revoked, once: the ones the owner placed in their place, the
	 * rest (never placed) after them by approval.
	 */
	order(): RunnerId[] {
		if (!this.#order) {
			const ids = this.list().map((r) => r.id);
			const placed = this.#db
				.prepare("SELECT id FROM runner_order ORDER BY pos")
				.all()
				.map((r) => String(r.id))
				.filter((id) => ids.includes(id));
			this.#order = [...placed, ...ids.filter((id) => !placed.includes(id))];
		}
		return [...this.#order];
	}

	/**
	 * Sets the order; runners it leaves out go after the ones it names. An
	 * id with no runner (yet, or any more) is kept but has no effect.
	 */
	setOrder(order: unknown): RunnerId[] {
		if (!isRunnerOrder(order))
			throw new RunnerError("order lists runner ids, each once");
		this.#db.exec("BEGIN");
		try {
			this.#db.exec("DELETE FROM runner_order");
			const ins = this.#db.prepare(
				"INSERT INTO runner_order (pos, id) VALUES (?, ?)",
			);
			for (const [i, id] of order.entries()) ins.run(i, id);
			this.#db.exec("COMMIT");
		} catch (e) {
			this.#db.exec("ROLLBACK");
			throw e;
		}
		this.#order = undefined;
		return this.order();
	}

	/**
	 * The agents the owner placed in the order tickets go by (FOX-178), those
	 * of runners not revoked. The relay adds the rest (it knows every agent).
	 */
	agentOrder(): Required<AgentRef>[] {
		this.#agentOrder ??= this.#db
			.prepare("SELECT runner, agent FROM agent_order ORDER BY pos")
			.all()
			.map((r) => ({ runner: String(r.runner), agent: String(r.agent) }));
		return this.#agentOrder.filter((a) => this.has(a.runner));
	}

	/** Sets that order; agents it leaves out go after the ones it names. */
	setAgentOrder(order: unknown) {
		if (!isAgentOrder(order))
			throw new RunnerError("order lists agents ({runner, agent}), each once");
		this.#db.exec("BEGIN");
		try {
			this.#db.exec("DELETE FROM agent_order");
			const ins = this.#db.prepare(
				"INSERT INTO agent_order (pos, runner, agent) VALUES (?, ?, ?)",
			);
			for (const [i, a] of order.entries()) ins.run(i, a.runner, a.agent);
			this.#db.exec("COMMIT");
		} catch (e) {
			this.#db.exec("ROLLBACK");
			throw e;
		}
		this.#agentOrder = undefined;
	}

	/**
	 * Tickets each runner may run at once (FOX-54), every runner not
	 * revoked; one never set (or a bad row) has the default.
	 */
	limits(): RunnerLimits {
		this.#limits ??= this.#readLimits("runner_limits");
		return { ...this.#limits };
	}

	/**
	 * Sets the limits it names (others keep theirs). An id with no runner
	 * (yet) is kept for when it has one.
	 */
	setLimits(limits: unknown): RunnerLimits {
		this.#writeLimits("runner_limits", limits);
		this.#limits = undefined;
		return this.limits();
	}

	/**
	 * Test jobs each runner not revoked runs at once (FOX-122), apart from its
	 * ticket limit; the same range and default.
	 */
	testLimits(): RunnerLimits {
		this.#testLimits ??= this.#readLimits("runner_test_limits");
		return { ...this.#testLimits };
	}

	setTestLimits(limits: unknown): RunnerLimits {
		this.#writeLimits("runner_test_limits", limits);
		this.#testLimits = undefined;
		return this.testLimits();
	}

	#readLimits(table: "runner_limits" | "runner_test_limits"): RunnerLimits {
		const out: RunnerLimits = {};
		for (const r of this.list()) out[r.id] = DEFAULT_RUNNER_LIMIT;
		for (const r of this.#db.prepare(`SELECT id, max FROM ${table}`).all())
			if (Object.hasOwn(out, String(r.id)) && isRunnerLimit(Number(r.max)))
				out[String(r.id)] = Number(r.max);
		return out;
	}

	#writeLimits(
		table: "runner_limits" | "runner_test_limits",
		limits: unknown,
	): void {
		if (!isRunnerLimits(limits))
			throw new RunnerError(
				`limits give runners each a whole number ${RUNNER_LIMIT_MIN}–${RUNNER_LIMIT_MAX}`,
			);
		const ins = this.#db.prepare(
			`INSERT OR REPLACE INTO ${table} (id, max) VALUES (?, ?)`,
		);
		this.atomic(() => {
			for (const [id, max] of Object.entries(limits)) ins.run(id, max);
		});
	}

	/**
	 * What each runner not revoked may take (FOX-121): a capability with no
	 * row (a hub.db from before, a new runner) is on.
	 */
	caps(): Record<RunnerId, RunnerCaps> {
		if (!this.#caps) {
			const out: Record<RunnerId, RunnerCaps> = {};
			for (const r of this.list()) out[r.id] = { ...ALL_CAPS };
			for (const r of this.#db
				.prepare("SELECT id, cap, enabled FROM runner_caps")
				.all()) {
				const c = out[String(r.id)];
				const cap = String(r.cap);
				if (c && (RUNNER_CAPS as readonly string[]).includes(cap))
					c[cap as keyof RunnerCaps] = Number(r.enabled) !== 0;
			}
			this.#caps = out;
		}
		return structuredClone(this.#caps);
	}

	/** Turns some of a runner's capabilities on or off; returns all of its. */
	setCaps(id: RunnerId, caps: unknown): RunnerCaps {
		if (!this.has(id)) throw new RunnerError("no such runner");
		if (!isRunnerCapsPatch(caps))
			throw new RunnerError(
				`caps turn ${RUNNER_CAPS.join(" / ")} on or off (true / false)`,
			);
		const ins = this.#db.prepare(
			"INSERT OR REPLACE INTO runner_caps (id, cap, enabled) VALUES (?, ?, ?)",
		);
		this.#db.exec("BEGIN");
		try {
			for (const [cap, on] of Object.entries(caps))
				ins.run(id, cap, on ? 1 : 0);
			this.#db.exec("COMMIT");
		} catch (e) {
			this.#db.exec("ROLLBACK");
			throw e;
		}
		this.#caps = undefined;
		return this.caps()[id];
	}

	/**
	 * The repos each runner not revoked does not handle (FOX-149): only the
	 * pairs turned off are stored, so a runner, a repo or a hub.db new to
	 * this handles everything. Runners with none off are left out.
	 */
	repoOff(): Record<RunnerId, string[]> {
		if (!this.#repoOff) {
			const ids = new Set(this.list().map((r) => r.id));
			const out: Record<RunnerId, string[]> = {};
			for (const r of this.#db
				.prepare("SELECT id, repo FROM runner_repo_off ORDER BY repo")
				.all()) {
				const id = String(r.id);
				if (!ids.has(id)) continue;
				out[id] ??= [];
				out[id].push(String(r.repo));
			}
			this.#repoOff = out;
		}
		return structuredClone(this.#repoOff);
	}

	/**
	 * Turns some repos on (handled) or off for a runner (`{name: bool}`);
	 * returns the ones it does not handle. Callers check the names.
	 */
	setRepos(id: RunnerId, repos: unknown): string[] {
		if (!this.has(id)) throw new RunnerError("no such runner");
		if (
			!repos ||
			typeof repos !== "object" ||
			Array.isArray(repos) ||
			!Object.values(repos).every((v) => typeof v === "boolean")
		)
			throw new RunnerError("repos turn repo names on or off (true / false)");
		const on = this.#db.prepare(
			"DELETE FROM runner_repo_off WHERE id = ? AND repo = ?",
		);
		const off = this.#db.prepare(
			"INSERT OR REPLACE INTO runner_repo_off (id, repo) VALUES (?, ?)",
		);
		this.atomic(() => {
			for (const [repo, handles] of Object.entries(repos))
				(handles ? on : off).run(id, repo);
		});
		this.#repoOff = undefined;
		return this.repoOff()[id] ?? [];
	}

	/** Forgets a deleted repo's off rows, so a new repo of that name starts handled. */
	dropRepo(repo: string) {
		this.#db.prepare("DELETE FROM runner_repo_off WHERE repo = ?").run(repo);
		this.#repoOff = undefined;
	}

	/**
	 * The owner's switches of each agent (FOX-177), runner id → agent id →
	 * settings; only agents with a switch the owner set have a row, so an
	 * agent new to the hub has everything on but art and draw (agentSettingsOf).
	 */
	agentSettings(): Record<RunnerId, Record<string, AgentCaps>> {
		if (!this.#agents) {
			const out: Record<RunnerId, Record<string, AgentCaps>> = {};
			for (const r of this.#db
				.prepare("SELECT runner, agent, name, enabled FROM agent_settings")
				.all()) {
				const name = String(r.name);
				if (!(AGENT_SETTINGS as readonly string[]).includes(name)) continue;
				const runner = out[String(r.runner)] ?? {};
				out[String(r.runner)] = runner;
				const a = runner[String(r.agent)] ?? { ...DEFAULT_AGENT_SETTINGS };
				runner[String(r.agent)] = a;
				a[name as keyof AgentCaps] = Number(r.enabled) !== 0;
			}
			this.#agents = out;
		}
		return structuredClone(this.#agents);
	}

	/** Sets some of an agent's switches; returns all of them. */
	setAgent(id: RunnerId, agent: string, patch: unknown): AgentCaps {
		if (!this.has(id)) throw new RunnerError("no such runner");
		if (!isAgentId(agent)) throw new RunnerError("no such agent");
		if (
			!patch ||
			typeof patch !== "object" ||
			Array.isArray(patch) ||
			!Object.keys(patch).length ||
			!Object.entries(patch).every(
				([k, on]) =>
					(AGENT_SETTINGS as readonly string[]).includes(k) &&
					typeof on === "boolean",
			)
		)
			throw new RunnerError(
				`agent settings turn ${AGENT_SETTINGS.join(" / ")} on or off (true / false)`,
			);
		const ins = this.#db.prepare(
			"INSERT OR REPLACE INTO agent_settings (runner, agent, name, enabled) VALUES (?, ?, ?, ?)",
		);
		this.#db.exec("BEGIN");
		try {
			for (const [name, on] of Object.entries(patch))
				ins.run(id, agent, name, on ? 1 : 0);
			this.#db.exec("COMMIT");
		} catch (e) {
			this.#db.exec("ROLLBACK");
			throw e;
		}
		this.#agents = undefined;
		return agentSettingsOf(this.agentSettings(), id, agent);
	}

	/** The accounts whose stop thresholds the owner set (FOX-197), in percent. */
	thresholds(): AccountThresholds[] {
		return this.#db
			.prepare(
				"SELECT account, five_hour, seven_day FROM account_thresholds ORDER BY account",
			)
			.all()
			.map((r) => ({
				account: String(r.account),
				five_hour: Number(r.five_hour),
				seven_day: Number(r.seven_day),
			}));
	}

	/** One account's stop thresholds (the defaults until set, or with no account). */
	thresholdsOf(account: string | undefined): StopThresholds {
		const t = this.thresholds().find((x) => x.account === account);
		return t
			? { five_hour: t.five_hour, seven_day: t.seven_day }
			: { ...DEFAULT_STOP_THRESHOLDS };
	}

	setThresholds(account: string, t: unknown): StopThresholds {
		if (!isStopThresholds(t))
			throw new RunnerError(
				`Thresholds must be whole numbers from ${STOP_THRESHOLD_MIN} to ${STOP_THRESHOLD_MAX}`,
			);
		this.#db
			.prepare(
				"INSERT OR REPLACE INTO account_thresholds (account, five_hour, seven_day) VALUES (?, ?, ?)",
			)
			.run(account, t.five_hour, t.seven_day);
		return this.thresholdsOf(account);
	}

	/**
	 * What an account's 5-hour window is worth (FOX-196): what the owner
	 * typed, else what its use so far says; undefined while neither does.
	 */
	totalOf(account: string | undefined): AccountTotal | undefined {
		if (account === undefined) return undefined;
		const manual = this.#db
			.prepare("SELECT usd FROM account_totals WHERE account = ?")
			.get(account);
		if (manual) return { usd: Number(manual.usd), manual: true };
		const usd = measuredTotal(this.useOf(account));
		return usd === undefined ? undefined : { usd, manual: false };
	}

	/** The owner's 5-hour total for an account; null = back to the measured one. */
	setTotal(account: string, usd: unknown): AccountTotal | undefined {
		if (usd !== null && !isUsd(usd))
			throw new RunnerError(
				`The 5-hour total must be more than $0 and at most $${USD_MAX}`,
			);
		if (usd === null)
			this.#db
				.prepare("DELETE FROM account_totals WHERE account = ?")
				.run(account);
		else
			this.#db
				.prepare(
					"INSERT OR REPLACE INTO account_totals (account, usd) VALUES (?, ?)",
				)
				.run(account, usd);
		return this.totalOf(account);
	}

	/** An account's use as measured so far (account-use.ts). */
	useOf(account: string): AccountUse {
		const r = this.#db
			.prepare("SELECT doc FROM account_use WHERE account = ?")
			.get(account);
		return r ? JSON.parse(String(r.doc)) : NO_USE;
	}

	setUse(account: string, use: AccountUse) {
		this.#db
			.prepare(
				"INSERT OR REPLACE INTO account_use (account, doc) VALUES (?, ?)",
			)
			.run(account, JSON.stringify(use));
	}

	/** Forgets a deleted agent's switches and place in the order (a new one never reuses its id). */
	dropAgent(id: RunnerId, agent: string) {
		this.#db
			.prepare("DELETE FROM agent_settings WHERE runner = ? AND agent = ?")
			.run(id, agent);
		this.#db
			.prepare("DELETE FROM agent_order WHERE runner = ? AND agent = ?")
			.run(id, agent);
		this.#agents = undefined;
		this.#agentOrder = undefined;
	}

	/** Revokes the runner with that key (its record is kept); true if there was one. */
	remove(pub: string): boolean {
		const done =
			Number(
				this.#db
					.prepare(
						"UPDATE runners SET revoked_at = ? WHERE pub = ? AND revoked_at IS NULL",
					)
					.run(this.#now(), pub).changes,
			) > 0;
		this.#order = undefined;
		this.#limits = undefined;
		this.#testLimits = undefined;
		this.#caps = undefined;
		this.#repoOff = undefined;
		return done;
	}
}

/** What the owner switches per agent (FOX-177): the names of AgentCaps. */
export const AGENT_SETTINGS = ["tickets", "chat", "art", "draw"] as const;

const DEFAULT_AGENT_SETTINGS: Readonly<AgentCaps> = {
	tickets: true,
	chat: true,
	art: false,
	draw: false,
};

/** Also made by hub migration 0005-agents. */
export const AGENT_SETTINGS_TABLE = `CREATE TABLE IF NOT EXISTS agent_settings (
	runner TEXT NOT NULL,
	agent TEXT NOT NULL,
	name TEXT NOT NULL,
	enabled INTEGER NOT NULL,
	PRIMARY KEY (runner, agent, name)
);`;

/** One agent's switches out of agentSettings(); no row = the default. */
export const agentSettingsOf = (
	all: Record<RunnerId, Record<string, AgentCaps>>,
	id: RunnerId,
	agent: string,
): AgentCaps => ({ ...DEFAULT_AGENT_SETTINGS, ...all[id]?.[agent] });

function row(r: Record<string, unknown>): RunnerRecord {
	return {
		id: String(r.id),
		pub: String(r.pub),
		name: String(r.name),
		approvedAt: String(r.approved_at),
		...(r.revoked_at != null && { revokedAt: String(r.revoked_at) }),
	};
}
