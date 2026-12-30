/**
 * The daily full test of main (FOX-70): once a day, at the owner's time
 * (the hub's local time), the hub asks the owner's chosen runner to run a
 * repo's `.fox/test-unit` and `.fox/test-e2e` at the newest commit
 * of its base on `fox-sync`; the runner sends back one record per repo.
 */
import { isRunnerId, type RunnerId } from "./runner-id.ts";
import { tapResults } from "./tap.ts";

/** Which runner runs it, and when ("HH:MM", the hub's local time). */
export interface DailySettings {
	runner: RunnerId;
	time: string;
}

/** Where one kind of a repo's tests would run now, worked out by the hub (the Tests tab). */
export interface TestPlace {
	/** The runner that sends them to the Claude cloud. */
	cloud?: RunnerId;
	/** Else the runners that can take them, in order; an offline one is waited for. */
	runners: { id: RunnerId; offline?: true }[];
	/** Why not the cloud though it is on, or why no runner runs them now. */
	why?: string;
}

/** A row of the Tests tab's table. */
export interface RepoTests {
	repo: string;
	/** The owner switched its tests to the Claude cloud. */
	cloud: boolean;
	daily: TestPlace;
	e2e: TestPlace;
	unit: TestPlace;
}

/** An e2e file that passed only when run again (`# flaky: <path> …`, FOX-284). */
export interface DailyFlaky {
	file: string;
	/** What failed the first time, as the script says it. */
	first: string;
}

/** How long an e2e file took, its rerun included (`# file time <path> <seconds>`, FOX-284). */
export interface DailyFileTime {
	file: string;
	seconds: number;
}

/** One suite's result in a daily record. */
export interface DailyPart {
	pass: number;
	fail: number;
	skip: number;
	/** The script exited 0. */
	ok: boolean;
	/** Names of the failed tests (TAP `not ok`, not a suite failing for its children). */
	failed: string[];
	/** Last part of the output. */
	tail: string;
	/** Killed at the runner's time limit (its counts are partial). */
	timedOut?: true;
	/** Absent: the script named none. */
	flaky?: DailyFlaky[];
	/** In the order they ran. Absent: the script printed none. */
	times?: DailyFileTime[];
}

/** The run was the Claude cloud's (FOX-278), started or tried by the runner. */
export interface DailyCloudRun {
	/** The cloud session's page, once it started. */
	url?: string;
}

/** What a runner sends back for one repo (op `daily.result`). */
export interface DailyResult {
	repo: string;
	commit: string;
	unit: DailyPart;
	e2e: DailyPart;
	/** Absent: the runner ran the tests itself. */
	cloud?: DailyCloudRun;
}

/** The planner the owner started for a record with Make draft (FOX-245). */
export interface DailyPlan {
	session: string;
	/** It was closed without a draft: Make draft again. */
	closed?: true;
	/** The ticket its first draft became. */
	ticket?: number;
}

/** A stored record: the hub adds the id, the time it got it and the runner it came from. */
export interface DailyRecord extends DailyResult {
	id: number;
	/**
	 * Why nothing ran (FOX-149: the runner does not handle this repo); its
	 * commit is "" and both parts are empty then. Not a failure.
	 */
	skipped?: string;
	/** ISO time (hub clock). */
	at: string;
	runner: RunnerId;
	plan?: DailyPlan;
}

/** Records the hub keeps of each repo; older ones are deleted. */
export const DAILY_KEEP = 30;
/** Output kept per suite. */
export const DAILY_TAIL = 4000;
const MAX_FAILED = 50;
const MAX_NAME = 300;
const MAX_FIRST = 1000;
const MAX_TIMES = 2000;

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** "HH:MM", 00:00 to 23:59. */
export const isDayTime = (v: unknown): v is string =>
	typeof v === "string" && TIME.test(v);

/** The owner's settings, or why not (English, shown in the page). */
export function parseDailySettings(v: unknown): DailySettings | string {
	const o = (typeof v === "object" && v !== null ? v : {}) as Record<
		string,
		unknown
	>;
	if (!isRunnerId(o.runner))
		return `No such runner: ${String(o.runner ?? "(empty)").slice(0, 40)}`;
	if (!isDayTime(o.time))
		return `Time must be HH:MM (00:00 to 23:59): ${String(o.time ?? "(empty)").slice(0, 40)}`;
	return { runner: o.runner, time: o.time };
}

const count = (v: unknown) =>
	Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : 0;

/** `v`'s objects that have a file name, at most `max`. */
const filesOf = (v: unknown, max: number) =>
	(Array.isArray(v) ? v : [])
		.filter((x) => typeof x?.file === "string" && x.file)
		.slice(0, max)
		.map((x) => ({ ...x, file: x.file.slice(0, MAX_NAME) }));

/** The flaky files and file times of a part, checked and capped; one that is empty is left out. */
function fileFacts(o: {
	flaky?: unknown;
	times?: unknown;
}): Pick<DailyPart, "flaky" | "times"> {
	const flaky = filesOf(o.flaky, MAX_FAILED).map(({ file, first }) => ({
		file,
		first: typeof first === "string" ? first.slice(0, MAX_FIRST) : "",
	}));
	const times = filesOf(o.times, MAX_TIMES)
		.filter(({ seconds }) => Number.isFinite(seconds) && seconds >= 0)
		.map(({ file, seconds }) => ({ file, seconds }));
	return {
		...(flaky.length > 0 && { flaky }),
		...(times.length > 0 && { times }),
	};
}

function partOf(v: unknown): DailyPart | undefined {
	if (typeof v !== "object" || v === null) return;
	const o = v as Record<string, unknown>;
	if (typeof o.ok !== "boolean") return;
	return {
		pass: count(o.pass),
		fail: count(o.fail),
		skip: count(o.skip),
		ok: o.ok,
		failed: Array.isArray(o.failed)
			? o.failed
					.filter((x): x is string => typeof x === "string")
					.slice(0, MAX_FAILED)
					.map((x) => x.slice(0, MAX_NAME))
			: [],
		tail: typeof o.tail === "string" ? o.tail.slice(-DAILY_TAIL) : "",
		...(o.timedOut === true && { timedOut: true as const }),
		...fileFacts(o),
	};
}

/** `v` when it is an https URL to link to. */
export const httpsUrl = (v: unknown): string | undefined =>
	typeof v === "string" &&
	v.length <= 500 &&
	URL.parse(v)?.protocol === "https:"
		? v
		: undefined;

/** A runner's word on its cloud run, checked; undefined = none. */
export function cloudOf(v: unknown): DailyCloudRun | undefined {
	if (typeof v !== "object" || v === null) return;
	const url = httpsUrl((v as Record<string, unknown>).url);
	return url ? { url } : {};
}

/** A runner's `daily.result`, checked and capped; undefined if malformed. */
export function parseDailyResult(v: unknown): DailyResult | undefined {
	if (typeof v !== "object" || v === null) return;
	const o = v as Record<string, unknown>;
	const unit = partOf(o.unit);
	const e2e = partOf(o.e2e);
	if (
		typeof o.repo !== "string" ||
		!o.repo ||
		o.repo.length > 200 ||
		typeof o.commit !== "string" ||
		!/^[0-9a-f]{40,64}$/.test(o.commit) ||
		!unit ||
		!e2e
	)
		return;
	const cloud = cloudOf(o.cloud);
	return {
		repo: o.repo,
		commit: o.commit,
		unit,
		e2e,
		...(cloud && { cloud }),
	};
}

/**
 * The first moment strictly after `after` (ms) whose local time is
 * `time` (HH:MM): today's, or else tomorrow's.
 */
export function nextDailyAt(time: string, after: number): number {
	const [h, m] = time.split(":").map(Number);
	const d = new Date(after);
	d.setHours(h, m, 0, 0);
	if (d.getTime() <= after) d.setDate(d.getDate() + 1);
	return d.getTime();
}

/**
 * The failed tests in TAP lines: each `not ok` line's name and the line
 * range of it with its YAML diagnostics, except TODO / SKIP ones and a
 * suite that failed only because its children did (`failureType:
 * 'subtestsFailed'`, whose children are listed themselves).
 */
function tapFailures(
	lines: string[],
): { name: string; start: number; end: number }[] {
	const found: { name: string; start: number; end: number }[] = [];
	for (const { ok, start, end } of tapResults(lines)) {
		const t = /^\s*not ok \d+(?: - (.*))?$/.exec(lines[start]);
		if (ok || !t) continue;
		const suite = lines
			.slice(start, end + 1)
			.some((l) => /failureType:\s*'subtestsFailed'/.test(l));
		if (!suite) found.push({ name: t[1] ?? "", start, end });
	}
	return found;
}

/**
 * From TAP output: skipped tests (`# skipped N` summaries, summed) and the
 * names of the failed tests (`tapFailures`).
 */
export function tapDetails(out: string): { skip: number; failed: string[] } {
	let skip = 0;
	const lines = out.split("\n");
	for (const l of lines) {
		const sum = /^#\s+skipped\s+(\d+)\s*$/.exec(l);
		if (sum) skip += Number(sum[1]);
	}
	const failed = tapFailures(lines)
		.slice(0, MAX_FAILED)
		.map((f) => f.name.replace(/\\#/g, "#").slice(0, MAX_NAME));
	return { skip, failed };
}

/**
 * The `# flaky: <path> …` and `# file time <path> <seconds>` lines of an e2e
 * script's output (FOX-284); what it did not print is absent.
 */
export const tapFiles = (out: string) =>
	fileFacts({
		flaky: [...out.matchAll(/^# flaky: (\S+) *(.*)$/gm)].map(
			([, file, rest]) => ({
				file,
				first: rest.replace(/^passed when run again; first: /, ""),
			}),
		),
		times: [...out.matchAll(/^# file time (\S+) (\d+(?:\.\d+)?)$/gm)].map(
			([, file, seconds]) => ({ file, seconds: Number(seconds) }),
		),
	});

/** At most this much of the tail goes to failures, so the output's end still shows. */
const FAILURE_SHARE = 0.6;
/** At most this much of one failure's TAP block, so several fit. */
const FAILURE_BLOCK = 800;

/**
 * The last `max` characters of TAP output, except that when it is longer
 * than `max` and has failed tests (as `tapDetails` counts them), their
 * `not ok` lines with their YAML diagnostics (error, expected, actual…)
 * come first, each cut to `FAILURE_BLOCK` and all to `FAILURE_SHARE` of
 * `max`, then the end of the output (FOX-125: the early failures of a
 * long run were cut off, so nobody saw why).
 */
export function tapTail(out: string, max: number): string {
	if (out.length <= max) return out;
	const lines = out.split("\n");
	const cap = Math.floor(max * FAILURE_SHARE);
	const blocks: string[] = [];
	let size = 0;
	for (const f of tapFailures(lines)) {
		if (size > cap) break; // the rest would be cut anyway
		const text = lines.slice(f.start, f.end + 1).join("\n");
		const block =
			text.length > FAILURE_BLOCK ? `${text.slice(0, FAILURE_BLOCK)}…` : text;
		blocks.push(block);
		size += block.length + 1;
	}
	if (!blocks.length) return out.slice(-max);
	let head = `# failed tests:\n${blocks.join("\n")}`;
	if (head.length > cap) head = `${head.slice(0, cap - 1)}…`;
	return head + TAIL_GAP + out.slice(-(max - head.length - TAIL_GAP.length));
}

/** Between `tapTail`'s failures and the output's end. */
const TAIL_GAP = "\n# … (end of the output:)\n";

/**
 * `note` then a `tapTail` result, within `max`: what does not fit is cut
 * from the start of the output's end part, so the failures stay.
 */
export function noteTail(note: string, tail: string, max: number): string {
	const all = `${note}\n${tail}`;
	const over = all.length - max;
	if (over <= 0) return all;
	const gap = all.indexOf(TAIL_GAP);
	if (gap < 0) return `${note}\n${tail.slice(over)}`;
	const from = gap + TAIL_GAP.length;
	return all.slice(0, from) + all.slice(from + over);
}

/** A failed test with no `[FOX-N ACn]` tag, and its suite (FOX-171). */
export interface DailyUntagged {
	suite: "unit" | "e2e";
	name: string;
}

/**
 * What a repo's record says at a glance (FOX-171, the 每日測試 tab's status
 * rows): all passed; failed, its failed tests grouped by the tickets their
 * `[FOX-N ACn]` tags name (ids in order, each with its criteria in order)
 * plus the untagged ones, and `reasons` (the tails of suites that failed
 * without naming a failed test, or did not run); or did not run (`skipped`,
 * or a suite with no counts or killed at the time limit, and no failed
 * test named), with why.
 */
export type DailyReport =
	| { state: "passed" }
	| {
			state: "failed";
			tickets: { id: number; criteria: string[] }[];
			untagged: DailyUntagged[];
			reasons: string[];
	  }
	| { state: "not-run"; reasons: string[] };

export const DAILY_SUITES = ["unit", "e2e"] as const;

/** The suite never got going (no counts) or was killed at the time limit. */
export const didNotRun = (p: DailyPart) =>
	p.timedOut === true || (!p.ok && p.pass + p.fail + p.skip === 0);

/** Whether Make draft is for this record (FOX-245): a failure, a run that could not start, or a flaky e2e file (FOX-284). */
export const dailyPlannable = (r: DailyRecord) =>
	!r.skipped && (dailyReport(r).state !== "passed" || !!r.e2e.flaky);

/** How far back `dailyFlakyCounts` looks. */
export const DAILY_FLAKY_DAYS = 14;

/** In how many of `records` of the last DAILY_FLAKY_DAYS before `now` (ms) each e2e file was flaky, most first. */
export function dailyFlakyCounts(
	records: readonly DailyRecord[],
	now: number,
): { file: string; count: number }[] {
	const since = now - DAILY_FLAKY_DAYS * 86_400_000;
	const counts = new Map<string, number>();
	for (const r of records)
		if (Date.parse(r.at) >= since)
			for (const { file } of r.e2e.flaky ?? [])
				counts.set(file, (counts.get(file) ?? 0) + 1);
	return [...counts]
		.map(([file, count]) => ({ file, count }))
		.sort((a, b) => b.count - a.count || (a.file < b.file ? -1 : 1));
}

const acNumber = (ac: string) => Number(ac.slice(2));

export function dailyReport(r: DailyRecord): DailyReport {
	if (r.skipped) return { state: "not-run", reasons: [r.skipped] };
	const tickets = new Map<number, Set<string>>();
	const untagged: DailyUntagged[] = [];
	// Suites that failed without a failed test to show: their tails say why.
	const reasons = new Set<string>();
	for (const suite of DAILY_SUITES) {
		const p = r[suite];
		for (const name of p.failed) {
			const tags = [...name.matchAll(/\[FOX-(\d+) (AC\d+)\]/g)];
			if (!tags.length) untagged.push({ suite, name });
			for (const [, id, ac] of tags) {
				const set = tickets.get(Number(id)) ?? new Set<string>();
				set.add(ac);
				tickets.set(Number(id), set);
			}
		}
		if (!p.failed.length && (!p.ok || p.fail > 0 || p.timedOut))
			reasons.add(p.tail);
	}
	const named = tickets.size + untagged.length > 0;
	if (!named && !reasons.size) return { state: "passed" };
	if (!named && DAILY_SUITES.some((s) => didNotRun(r[s])))
		return { state: "not-run", reasons: [...reasons] };
	return {
		state: "failed",
		tickets: [...tickets]
			.sort(([a], [b]) => a - b)
			.map(([id, set]) => ({
				id,
				criteria: [...set].sort((a, b) => acNumber(a) - acNumber(b)),
			})),
		untagged,
		reasons: [...reasons],
	};
}
