import { join } from "node:path";
import { DEFAULT_QUOTA_THRESHOLDS, type QuotaReport } from "@fox/shared";
import { ensurePrivateDir, readJson, writePrivate } from "./store.ts";

/**
 * Rate-limit state from claude's `rate_limit_event` lines, as the runner
 * saw them in any session. Decides whether a new ticket may start, and
 * which interrupted managers to resume when a limit resets. Real events:
 *
 *   {"type":"rate_limit_event","rate_limit_info":{"status":"allowed",
 *    "resetsAt":1795698000,"rateLimitType":"five_hour",
 *    "overageStatus":"rejected",…,"unifiedWindows":{
 *      "five_hour":{"utilization":0.15,"resetsAt":1795698000,"status":"allowed"},
 *      "seven_day":{"utilization":0.12,"resetsAt":1796191200,"status":"allowed"}}}}
 *
 * resetsAt is unix seconds; stored here in ms. `overageStatus` is about paid
 * overage, not the limit, and is ignored.
 */
export interface Window {
	/** 0..1; absent when the event did not say. */
	utilization?: number;
	/** ms since epoch. */
	resetsAt: number;
	status: string;
}

export type Windows = Record<string, Window>;

export interface Thresholds {
	/** Utilization at or over which no new ticket starts, per window name. */
	[window: string]: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = { ...DEFAULT_QUOTA_THRESHOLDS };

/** A manager whose turn a rejected rate limit cut off, to resume at `at`. */
export interface PendingResume {
	sessionId: string;
	ticket: number;
	authorization: string;
	/** ms since epoch: the rejected event's (or the shut gate's) resetsAt. */
	at: number;
	/**
	 * Cut off by a restart, not by claude's limit: goes on as soon as no
	 * window shuts the gate (the owner raised a threshold, FOX-197), not
	 * only at `at`.
	 */
	cutOff?: true;
}

/** The fixed text the runner sends an interrupted manager. Never from the hub. */
export const RESUME_TEXT =
	"The usage limit has reset. Continue where you left off.";
/** The same for a ticket session whose turn died with the runner (FOX-185). */
export const RESTART_TEXT =
	"The runner restarted and cut off your last turn before it finished; the commands and subagents running then have all stopped. Check the current state first (git status, the files), then continue where you left off.";
/** The same for a session killed because its sandbox lost a read-only mount (FOX-316). */
export const SEALED_TEXT =
	"The agent settings on this machine were changed, so your sandbox had to be made again, which cut off your last turn; the commands and subagents running then have all stopped. Check the current state first (git status, the files), then continue where you left off.";
/** To a ticket session whose turn an error ended, once (FOX-357). */
export const ERROR_TEXT =
	"Your last turn was stopped by an error; commands and subagents running then may have stopped without finishing. Check the current state first (git status, the files), then continue where you left off.";
/** To a ticket session mid-turn when its machine is about to shut down (FOX-262). */
export const SHUTDOWN_TEXT = `This machine is shutting down soon. Finish only the step you are in the middle of, then stop: start no new step and no new subagent. Before you stop, record with "$FOX_RUNNER_BIN" ticket progress how far you got, what the next step is and the results your subagents have reported so far. Then end your turn; leave the ticket as it is (no blocker, no status change). You will get a message when it is time to go on.`;
/** To the same sessions, and those the shutdown cut off, once the machine is back or the shutdown is called off. */
export const GO_ON_TEXT = `The shutdown is over (or was called off): go on with your ticket. Commands and subagents that were running may have stopped without finishing. First read your last progress note ("$FOX_RUNNER_BIN" ticket show with your ticket's number) and check the current state (git status, the files), then continue from the next step.`;
/** To a ticket session mid-turn when the owner pauses it so the runner can update (FOX-416). */
export const UPDATE_TEXT = `The runner needs to update itself and is waiting for the running tickets to pause. Finish only the step you are in the middle of, then stop: start no new step and no new subagent. Before you stop, record with "$FOX_RUNNER_BIN" ticket progress how far you got, what the next step is and the results your subagents have reported so far. Then end your turn; leave the ticket as it is (no blocker, no status change). You will get a message when it is time to go on.`;
/** To the same sessions once the runner has updated, or the update was refused or called off. */
export const UPDATED_TEXT = `The pause for the runner's update is over: go on with your ticket. First read your last progress note ("$FOX_RUNNER_BIN" ticket show with your ticket's number) and check the current state (git status, the files), then continue from the next step.`;

const num = (v: unknown) =>
	typeof v === "number" && Number.isFinite(v) ? v : undefined;

function windowOf(o: unknown, fallbackStatus?: string): Window | undefined {
	if (typeof o !== "object" || o === null) return undefined;
	const w = o as Record<string, unknown>;
	const resetsAt = num(w.resetsAt);
	const status = typeof w.status === "string" ? w.status : fallbackStatus;
	if (resetsAt === undefined || !status) return undefined;
	const utilization = num(w.utilization);
	return {
		...(utilization !== undefined && { utilization }),
		resetsAt: resetsAt * 1000,
		status,
	};
}

/**
 * Windows a rate_limit_event reports: unifiedWindows when present, else the
 * top-level rateLimitType / utilization / resetsAt / status. A top-level
 * "rejected" always marks its rateLimitType window rejected.
 */
export function parseRateLimit(ev: unknown): Windows | undefined {
	if (typeof ev !== "object" || ev === null) return undefined;
	const e = ev as Record<string, unknown>;
	if (e.type !== "rate_limit_event") return undefined;
	const info = e.rate_limit_info as Record<string, unknown> | undefined;
	if (typeof info !== "object" || info === null) return undefined;
	const out: Windows = {};
	const unified = info.unifiedWindows;
	if (typeof unified === "object" && unified !== null)
		for (const [name, raw] of Object.entries(unified)) {
			const w = windowOf(raw);
			if (w) out[name] = w;
		}
	const type = typeof info.rateLimitType === "string" ? info.rateLimitType : "";
	if (type) {
		const top = windowOf(info);
		if (top && (!out[type] || top.status === "rejected"))
			out[type] = { ...out[type], ...top };
	}
	return Object.keys(out).length ? out : undefined;
}

/**
 * Whether a new ticket may start at `now`: no window rejected or at/over its
 * threshold (a window whose resetsAt has passed counts as 0), and no
 * interrupted manager waiting to be resumed. When not, `resetsAt` is when
 * that ends: the latest use block's reset with its window (or `rejected`),
 * else the latest pending resume (`resume`); `rejectedUntil` the latest
 * reset of a rejected window (FOX-120: only that holds a 續工 back).
 */
export function quotaGate(
	windows: Windows,
	thresholds: Thresholds,
	resumes: readonly PendingResume[],
	now: number,
): QuotaReport {
	let until: number | undefined;
	let reason: string | undefined;
	let rejectedUntil: number | undefined;
	for (const [name, w] of Object.entries(windows)) {
		if (w.resetsAt <= now) continue;
		if (w.status === "rejected")
			rejectedUntil = Math.max(rejectedUntil ?? 0, w.resetsAt);
		const limit = thresholds[name];
		const over =
			w.status === "rejected" ||
			(limit !== undefined && (w.utilization ?? 0) >= limit);
		if (!over) continue;
		if (until === undefined || w.resetsAt > until) {
			until = w.resetsAt;
			reason = w.status === "rejected" ? "rejected" : name;
		}
	}
	if (until !== undefined)
		return {
			ok: false,
			resetsAt: until,
			reason: reason as string,
			...(rejectedUntil !== undefined && { rejectedUntil }),
		};
	// A use block is reported as itself even when a resume ends later (the
	// hub lets a manual 開工 through a gate shut only for a resume, #54);
	// once it ends, the next report names the resume.
	if (resumes.length)
		return {
			ok: false,
			resetsAt: Math.max(...resumes.map((r) => r.at)),
			reason: "resume",
		};
	return { ok: true };
}

interface Saved {
	windows: Windows;
	resumes: PendingResume[];
	/** ms since epoch of the last observe (FOX-43: the probe waits for silence). */
	observedAt?: number;
}

/** QuotaState persisted in stateDir/quota.json (0600), so a restart keeps pauses and resumes. */
export class QuotaStore {
	readonly #path: string;
	readonly #thresholds: () => Thresholds;
	#s: Saved = { windows: {}, resumes: [] };

	private constructor(stateDir: string, thresholds: () => Thresholds) {
		this.#path = join(stateDir, "quota.json");
		this.#thresholds = thresholds;
	}

	/** `thresholds` is asked at every look: the owner may change them any time (FOX-197). */
	static async open(
		stateDir: string,
		thresholds: () => Thresholds = () => DEFAULT_THRESHOLDS,
	): Promise<QuotaStore> {
		await ensurePrivateDir(stateDir);
		const q = new QuotaStore(stateDir, thresholds);
		const saved = await readJson<Partial<Saved>>(q.#path);
		q.#s = {
			windows: saved?.windows ?? {},
			resumes: Array.isArray(saved?.resumes) ? saved.resumes : [],
			observedAt: num(saved?.observedAt),
		};
		return q;
	}

	get windows(): Readonly<Windows> {
		return this.#s.windows;
	}

	get resumes(): readonly PendingResume[] {
		return this.#s.resumes;
	}

	gate(now = Date.now()): QuotaReport {
		return quotaGate(this.#s.windows, this.#thresholds(), this.#s.resumes, now);
	}

	/** When a rate_limit_event last came in (undefined: never, as far as quota.json knows). */
	get observedAt(): number | undefined {
		return this.#s.observedAt;
	}

	/**
	 * The gate plus every window with a utilization (FOX-43), for the
	 * status frame.
	 */
	report(now = Date.now()): QuotaReport {
		const windows: NonNullable<QuotaReport["windows"]> = {};
		for (const [name, w] of Object.entries(this.#s.windows))
			if (w.utilization !== undefined)
				windows[name] = { utilization: w.utilization, resetsAt: w.resetsAt };
		return {
			...this.gate(now),
			...(Object.keys(windows).length && { windows }),
		};
	}

	async observe(windows: Windows, now = Date.now()) {
		const next = { ...this.#s.windows };
		for (const [name, w] of Object.entries(windows)) {
			const old = next[name];
			// A window reported without its utilization (top-level only) keeps
			// the one known for the same period, so the header keeps showing it.
			next[name] =
				w.utilization === undefined &&
				old?.utilization !== undefined &&
				old.resetsAt === w.resetsAt
					? { ...w, utilization: old.utilization }
					: w;
		}
		this.#s.windows = next;
		this.#s.observedAt = now;
		await this.#save();
	}

	async addResume(r: PendingResume) {
		this.#s.resumes = [
			...this.#s.resumes.filter((x) => x.sessionId !== r.sessionId),
			r,
		];
		await this.#save();
	}

	/** Takes the resumes due at `now` off the list. */
	async takeDue(now = Date.now()): Promise<PendingResume[]> {
		const due = this.#s.resumes.filter((r) => r.at <= now);
		if (!due.length) return [];
		this.#s.resumes = this.#s.resumes.filter((r) => r.at > now);
		await this.#save();
		return due;
	}

	/** Takes the `cutOff` resumes off the list once no window shuts the gate. */
	async takeAllowed(now = Date.now()): Promise<PendingResume[]> {
		if (this.gate(now).reason !== "resume") return [];
		const allowed = this.#s.resumes.filter((r) => r.cutOff);
		if (!allowed.length) return [];
		this.#s.resumes = this.#s.resumes.filter((r) => !r.cutOff);
		await this.#save();
		return allowed;
	}

	async #save() {
		await writePrivate(this.#path, `${JSON.stringify(this.#s, null, 1)}\n`);
	}
}
