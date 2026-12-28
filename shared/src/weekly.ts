/**
 * The weekly check (FOX-261): once a week, at the owner's time (the hub's
 * local time), the hub asks the owner's chosen runner to open one planner
 * per ticked repo, which looks for the one refactor most worth doing.
 */
import { isDayTime } from "./daily.ts";
import {
	type Envelope,
	isEnvelope,
	signEnvelope,
	type VerifierOptions,
	verifySignature,
} from "./envelope.ts";
import { MAX_REPOS } from "./frames.ts";
import type { SigningKey } from "./keys.ts";
import { badRepoName } from "./repo-config.ts";
import { isRunnerId, type RunnerId } from "./runner-id.ts";

/**
 * The owner's settings, signed by their device on Save and kept by the hub.
 * All it allows is "open the weekly check's planner on these repos, on this
 * runner": the prompt is the runner's own. A stored grant like `repo.config`:
 * checked with the signing key only, never by the live Verifier.
 */
export const WEEKLY_CONFIG_TYPE = "weekly.config";

export interface WeeklySettings {
	runner: RunnerId;
	/** 0 (Sunday) to 6, the hub's local time. */
	day: number;
	/** "HH:MM", the hub's local time. */
	time: string;
	/** Names on the repo list. */
	repos: string[];
}

export interface WeeklyConfigBody extends WeeklySettings {
	v: 1;
}

export type WeeklyConfig = Envelope<
	typeof WEEKLY_CONFIG_TYPE,
	WeeklyConfigBody
>;

export const WEEKDAYS = [
	"Sunday",
	"Monday",
	"Tuesday",
	"Wednesday",
	"Thursday",
	"Friday",
	"Saturday",
] as const;

/** Why weekly settings are refused, if they are (English, shown in the page). */
export function badWeeklySettings(v: unknown): string | undefined {
	if (typeof v !== "object" || v === null) return "settings missing";
	const o = v as Record<string, unknown>;
	if (!isRunnerId(o.runner)) return "Runner: pick one";
	if (!Number.isInteger(o.day) || !WEEKDAYS[o.day as number])
		return "Day must be a day of the week";
	if (!isDayTime(o.time)) return "Time must be HH:MM (00:00 to 23:59)";
	if (!Array.isArray(o.repos) || !o.repos.length)
		return "Tick at least one repo (or turn the weekly check off)";
	if (o.repos.length > MAX_REPOS || new Set(o.repos).size !== o.repos.length)
		return "Repos: each one once";
	for (const r of o.repos) {
		const bad = badRepoName(r);
		if (bad) return `Repo ${bad}`;
	}
	return undefined;
}

/** Shape and values of signed settings; not the signature. */
export function isWeeklyConfig(x: unknown): x is WeeklyConfig {
	return (
		isEnvelope(x) &&
		x.type === WEEKLY_CONFIG_TYPE &&
		(x.body as { v?: unknown } | null)?.v === 1 &&
		badWeeklySettings(x.body) === undefined
	);
}

/** The owner's device signs the settings (Save in the Weekly check section). */
export function signWeeklyConfig(
	key: SigningKey,
	{ runner, day, time, repos }: WeeklySettings,
): Promise<WeeklyConfig> {
	const body: WeeklyConfigBody = { v: 1, runner, day, time, repos };
	return signEnvelope(key, WEEKLY_CONFIG_TYPE, body);
}

export type WeeklyConfigCheck =
	| { ok: true; settings: WeeklySettings }
	| { ok: false; error: string };

/** A runner's check of the settings the hub sent with a request to run. */
export async function checkWeeklyConfig(
	grant: unknown,
	lookup: VerifierOptions["lookup"],
): Promise<WeeklyConfigCheck> {
	const bad = (error: string): WeeklyConfigCheck => ({ ok: false, error });
	if (typeof (grant as { sig?: unknown } | null)?.sig !== "string")
		return bad("the weekly check's settings are not signed: press Save again");
	if (!isWeeklyConfig(grant))
		return bad("the weekly check's signed settings are malformed");
	const key = await lookup(grant.from);
	if (!key)
		return bad(
			"the weekly check's settings are signed by a device that is not paired with this runner: pair it, or press Save in a browser that is",
		);
	if (!(await verifySignature(grant, key)))
		return bad("the weekly check's settings do not match their signature");
	return { ok: true, settings: grant.body };
}

/** The first moment strictly after `after` (ms) that is `day` `time`, local time. */
export function nextWeeklyAt(day: number, time: string, after: number): number {
	const [h, m] = time.split(":").map(Number);
	const d = new Date(after);
	d.setDate(d.getDate() + ((day - d.getDay() + 7) % 7));
	d.setHours(h, m, 0, 0);
	if (d.getTime() <= after) d.setDate(d.getDate() + 7);
	return d.getTime();
}

/** One repo's part in one check, as the hub keeps it. */
export interface WeeklyRun {
	repo: string;
	/** The time it was set for (ISO). */
	at: string;
	runner: RunnerId;
	/** The planner it opened. */
	session?: string;
	/** The draft it made; with `error`, the earlier one still waiting. */
	ticket?: number;
	/** Its first turn ended: without a ticket, there was nothing worth doing. */
	done?: true;
	/** Why it did not run (no session), or did not finish. */
	error?: string;
}

/** The hub's answer to the page. */
export interface WeeklyState {
	/** Null until saved once. */
	settings: WeeklySettings | null;
	/** ISO time of the next check; none = turned off. */
	next?: string;
	/** Each repo's newest run, by name. */
	runs: WeeklyRun[];
}
