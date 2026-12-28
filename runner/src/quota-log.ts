import { appendFile, chmod, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { envDir } from "./paths.ts";
import { parseRateLimit, type Windows } from "./quota.ts";

/**
 * Calibration data for the quota: what one percent of a window costs in
 * tokens. claude's rate_limit_event carries no timestamp, so the runner logs
 * each change of utilization with its own clock in stateDir/quota-log.jsonl
 * (0600); `fox-runner quota report` joins that with the per-message token
 * usage claude writes to ~/.claude/projects and prints it per 5-hour window.
 */
export interface QuotaPoint {
	/** ms since epoch. */
	at: number;
	sessionId: string;
	/** window name → utilization 0..1 and resetsAt (ms). */
	windows: Record<string, { utilization: number; resetsAt: number }>;
}

export class QuotaLog {
	readonly #path: string;
	#last = "";

	constructor(stateDir: string) {
		this.#path = join(stateDir, "quota-log.jsonl");
	}

	get path() {
		return this.#path;
	}

	/** Appends a point when any window's utilization or reset changed since the last one. */
	async observe(at: number, sessionId: string, w: Windows) {
		const windows: QuotaPoint["windows"] = {};
		for (const [name, x] of Object.entries(w))
			if (x.utilization !== undefined)
				windows[name] = { utilization: x.utilization, resetsAt: x.resetsAt };
		const key = JSON.stringify(windows);
		if (!Object.keys(windows).length || key === this.#last) return;
		this.#last = key;
		const p: QuotaPoint = { at, sessionId, windows };
		await appendFile(this.#path, `${JSON.stringify(p)}\n`, { mode: 0o600 });
		await chmod(this.#path, 0o600);
	}
}

export async function readQuotaLog(path: string): Promise<QuotaPoint[]> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw e;
	}
	const out: QuotaPoint[] = [];
	for (const line of text.split("\n"))
		try {
			const p = JSON.parse(line) as QuotaPoint;
			if (typeof p.at === "number" && p.windows) out.push(p);
		} catch {}
	return out;
}

/** One API response's token usage, from a claude transcript line. */
export interface Usage {
	at: number;
	/** assistant message id, for joining with out.jsonl. */
	id: string;
	sessionId: string;
	input: number;
	cacheWrite: number;
	cacheRead: number;
	output: number;
}

/**
 * Relative weights in input-token units, from the API list-price ratios
 * (1h cache write 2×, cache read 0.1×, output 5×). Only for comparing
 * windows with each other; the subscription's own weighting is unknown,
 * which is what this report measures.
 */
export const WEIGHT = { input: 1, cacheWrite: 2, cacheRead: 0.1, output: 5 };
export const weighted = (u: Usage) =>
	u.input * WEIGHT.input +
	u.cacheWrite * WEIGHT.cacheWrite +
	u.cacheRead * WEIGHT.cacheRead +
	u.output * WEIGHT.output;

/** Usage lines of one transcript (assistant messages with usage, model not synthetic). */
export function parseTranscript(text: string): Usage[] {
	const out: Usage[] = [];
	for (const line of text.split("\n")) {
		if (!line.includes('"usage"')) continue;
		let o: Record<string, unknown>;
		try {
			o = JSON.parse(line);
		} catch {
			continue;
		}
		if (o.type !== "assistant") continue;
		const m = o.message as Record<string, unknown> | undefined;
		const u = m?.usage as Record<string, number> | undefined;
		const at = Date.parse(String(o.timestamp ?? ""));
		if (!m || !u || !Number.isFinite(at)) continue;
		if (String(m.model ?? "").startsWith("<")) continue;
		out.push({
			at,
			id: `${m.id ?? ""}`,
			sessionId: String(o.sessionId ?? ""),
			input: u.input_tokens ?? 0,
			cacheWrite: u.cache_creation_input_tokens ?? 0,
			cacheRead: u.cache_read_input_tokens ?? 0,
			output: u.output_tokens ?? 0,
		});
	}
	return out;
}

/**
 * Every usage line under the given claude projects dirs (subagent
 * transcripts included). One API response is written once per content
 * block, so lines are de-duplicated by message id.
 */
export async function loadUsage(dirs: readonly string[]): Promise<Usage[]> {
	const seen = new Set<string>();
	const out: Usage[] = [];
	for (const dir of dirs) {
		let files: string[];
		try {
			files = (await readdir(dir, { recursive: true })) as string[];
		} catch {
			continue;
		}
		for (const f of files) {
			if (!f.endsWith(".jsonl")) continue;
			for (const u of parseTranscript(await readFile(join(dir, f), "utf8"))) {
				const k = u.id || `${u.sessionId}@${u.at}`;
				if (seen.has(k)) continue;
				seen.add(k);
				out.push(u);
			}
		}
	}
	return out.sort((a, b) => a.at - b.at);
}

/** claude's transcripts: under CLAUDE_CONFIG_DIR (the runner's own, FOX-107), else ~/.claude. */
export const defaultProjectsDir = () =>
	join(
		envDir(process.env, "CLAUDE_CONFIG_DIR") ?? join(homedir(), ".claude"),
		"projects",
	);

/**
 * Points recovered from session out.jsonl files written before the log
 * existed: a rate_limit_event follows the assistant message it came with,
 * so it gets that message's transcript timestamp.
 */
export async function backfillPoints(
	sessionsDir: string,
	usage: readonly Usage[],
): Promise<QuotaPoint[]> {
	const when = new Map(usage.map((u) => [u.id, u.at]));
	const out: QuotaPoint[] = [];
	let ids: string[];
	try {
		ids = await readdir(sessionsDir);
	} catch {
		return [];
	}
	for (const sessionId of ids) {
		let text: string;
		try {
			text = await readFile(join(sessionsDir, sessionId, "out.jsonl"), "utf8");
		} catch {
			continue;
		}
		let last: number | undefined;
		for (const line of text.split("\n")) {
			if (!line) continue;
			let o: Record<string, unknown>;
			try {
				o = JSON.parse(line);
			} catch {
				continue;
			}
			if (o.type === "assistant") {
				const id = (o.message as { id?: string } | undefined)?.id;
				last = id ? when.get(id) : undefined;
				continue;
			}
			const w = parseRateLimit(o);
			if (!w || last === undefined) continue;
			const windows: QuotaPoint["windows"] = {};
			for (const [name, x] of Object.entries(w))
				if (x.utilization !== undefined)
					windows[name] = { utilization: x.utilization, resetsAt: x.resetsAt };
			if (Object.keys(windows).length)
				out.push({ at: last, sessionId, windows });
		}
	}
	return out;
}

const FIVE_HOURS = 5 * 3600_000;

/**
 * Anthropic has reduced 5-hour limits on weekdays 05:00–11:00 Pacific
 * (reported March 2026; whether it still applies is part of what this
 * report checks).
 */
export function isPeak(at: number): boolean {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: "America/Los_Angeles",
		weekday: "short",
		hour: "numeric",
		hourCycle: "h23",
	}).formatToParts(new Date(at));
	const wd = parts.find((p) => p.type === "weekday")?.value ?? "";
	const h = Number(parts.find((p) => p.type === "hour")?.value);
	return !["Sat", "Sun"].includes(wd) && h >= 5 && h < 11;
}

export interface Segment {
	from: number;
	to: number;
	/** utilization gained, in percentage points. */
	pct: number;
	/** weighted tokens spent in (from, to]. */
	weighted: number;
	peak: boolean;
}

export interface WindowReport {
	resetsAt: number;
	/** highest utilization seen, 0..1. */
	peakUtilization: number;
	calls: number;
	input: number;
	cacheWrite: number;
	cacheRead: number;
	output: number;
	weighted: number;
	/** weighted tokens per percentage point, over the window so far. */
	perPct?: number;
	/** the same split by peak / off-peak segments (only segments with a rise). */
	perPctPeak?: number;
	perPctOffPeak?: number;
	segments: Segment[];
}

/**
 * Per five_hour window (keyed by its resetsAt): tokens spent from the window
 * start to the last point, against the utilization reached. Segments run
 * between consecutive points; a segment is peak when its end is.
 */
export function buildReport(
	points: readonly QuotaPoint[],
	usage: readonly Usage[],
): WindowReport[] {
	const byWindow = new Map<number, QuotaPoint[]>();
	for (const p of points) {
		const w = p.windows.five_hour;
		if (!w) continue;
		const list = byWindow.get(w.resetsAt) ?? [];
		list.push(p);
		byWindow.set(w.resetsAt, list);
	}
	const sum = (from: number, to: number) =>
		usage.filter((u) => u.at > from && u.at <= to);
	const out: WindowReport[] = [];
	for (const [resetsAt, list] of [...byWindow].sort((a, b) => a[0] - b[0])) {
		list.sort((a, b) => a.at - b.at);
		const start = resetsAt - FIVE_HOURS;
		const last = list[list.length - 1] as QuotaPoint;
		const used = sum(start, last.at);
		const tot = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
		for (const u of used) {
			tot.input += u.input;
			tot.cacheWrite += u.cacheWrite;
			tot.cacheRead += u.cacheRead;
			tot.output += u.output;
		}
		const w = used.reduce((a, u) => a + weighted(u), 0);
		const util = (p: QuotaPoint) => p.windows.five_hour?.utilization ?? 0;
		const peakUtilization = Math.max(...list.map(util));
		const segments: Segment[] = [];
		let prevAt = start;
		let prevUtil = 0;
		for (const p of list) {
			if (util(p) < prevUtil) continue;
			const seg = sum(prevAt, p.at);
			segments.push({
				from: prevAt,
				to: p.at,
				pct: (util(p) - prevUtil) * 100,
				weighted: seg.reduce((a, u) => a + weighted(u), 0),
				peak: isPeak(p.at),
			});
			prevAt = p.at;
			prevUtil = util(p);
		}
		const ratio = (peak: boolean) => {
			const s = segments.filter((x) => x.peak === peak && x.pct > 0);
			const pct = s.reduce((a, x) => a + x.pct, 0);
			return pct > 0 ? s.reduce((a, x) => a + x.weighted, 0) / pct : undefined;
		};
		const pct = util(last) * 100;
		out.push({
			resetsAt,
			peakUtilization,
			calls: used.length,
			...tot,
			weighted: w,
			...(pct > 0 && { perPct: w / pct }),
			...(ratio(true) !== undefined && { perPctPeak: ratio(true) }),
			...(ratio(false) !== undefined && { perPctOffPeak: ratio(false) }),
			segments,
		});
	}
	return out;
}

const M = (n: number) => (n / 1e6).toFixed(2);
const K = (n: number | undefined) =>
	n === undefined ? "-" : `${(n / 1e3).toFixed(0)}k`;

export function formatReport(rows: readonly WindowReport[], tz?: string) {
	const t = (ms: number) =>
		new Date(ms).toLocaleString("sv-SE", { timeZone: tz }).slice(5, 16);
	const lines = [
		"weighted = input + 2×cache write + 0.1×cache read + 5×output (input-token units)",
		"window (resets)   max%  calls  cacheW   cacheR   out     weighted  per1%  peak/1%  off/1%",
	];
	for (const r of rows)
		lines.push(
			[
				t(r.resetsAt).padEnd(16),
				`${Math.round(r.peakUtilization * 100)}`.padStart(5),
				`${r.calls}`.padStart(6),
				`${M(r.cacheWrite)}M`.padStart(8),
				`${M(r.cacheRead)}M`.padStart(8),
				`${K(r.output)}`.padStart(6),
				`${M(r.weighted)}M`.padStart(10),
				K(r.perPct).padStart(6),
				K(r.perPctPeak).padStart(8),
				K(r.perPctOffPeak).padStart(7),
			].join(" "),
		);
	lines.push(
		"Usage is what claude logged on this machine; claude.ai, phones and other machines are not in it.",
	);
	return lines.join("\n");
}
