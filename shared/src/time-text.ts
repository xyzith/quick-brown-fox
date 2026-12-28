/**
 * Time text for every screen (FOX-87): one compact duration format and one
 * date-time format, local time. New UI uses these instead of its own.
 */

const two = (n: number) => String(n).padStart(2, "0");

/**
 * 45s / 5m3s / 2h10m / 1d2h (seconds dropped from an hour up, minutes from a
 * day up). `minutes`: to the nearest minute, at least 1m (5m / 2h10m / 1d2h);
 * `"floor"`: whole minutes gone by, at least 1m (a wait that must not read
 * as over before it is).
 */
export function durationText(
	ms: number,
	opts: { minutes?: boolean | "floor" } = {},
): string {
	const toMin = opts.minutes === "floor" ? Math.floor : Math.round;
	const s = opts.minutes
		? Math.max(1, toMin(ms / 60_000)) * 60
		: Math.max(0, Math.floor(ms / 1000));
	const d = Math.floor(s / 86_400);
	const h = Math.floor((s % 86_400) / 3600);
	const m = Math.floor((s % 3600) / 60);
	if (d) return `${d}d${h}h`;
	if (h) return `${h}h${m}m`;
	if (opts.minutes) return `${m}m`;
	return m ? `${m}m${s % 60}s` : `${s}s`;
}

/** 12/4 13:27 this year (of `now`), 2025/12/4 13:27 otherwise; an invalid string as is. */
export function dateTimeText(iso: string, now = new Date()): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return iso;
	const y = d.getFullYear() === now.getFullYear() ? "" : `${d.getFullYear()}/`;
	return `${y}${d.getMonth() + 1}/${d.getDate()} ${hhmm(d.getTime())}`;
}

/**
 * When a quota pause ends (FOX-120) or a chat item happened (FOX-219): HH:MM
 * when `ms` falls on today (local, of `now`), else dateTimeText's 12/10 14:00,
 * so a time days away is not read as today's.
 */
export function resetText(ms: number, now = new Date()): string {
	return new Date(ms).toDateString() === now.toDateString()
		? hhmm(ms)
		: dateTimeText(new Date(ms).toISOString(), now);
}

/** HH:MM in this machine's local time (the hub's, or the browser's). */
export function hhmm(ms: number): string {
	const d = new Date(ms);
	return `${two(d.getHours())}:${two(d.getMinutes())}`;
}
