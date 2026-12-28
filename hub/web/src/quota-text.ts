import type { QuotaWindow } from "../../../shared/src/index.ts";

/** Header labels of claude's rate-limit windows (FOX-43); others keep their name. */
const LABELS: Record<string, string> = {
	five_hour: "5h",
	seven_day: "7d",
	seven_day_sonnet: "son",
	seven_day_opus: "opus",
};
const ORDER = Object.keys(LABELS);

/** A window's header label: 5h, 7d, son, opus, else its own name. */
export function label(name: string): string {
	return Object.hasOwn(LABELS, name) ? LABELS[name] : name;
}

/** Known windows first (5h, 7d, son, opus), then the rest by name. */
export function ordered(windows: Record<string, QuotaWindow>) {
	const rank = (n: string) => {
		const i = ORDER.indexOf(n);
		return i === -1 ? ORDER.length : i;
	};
	return Object.entries(windows).sort(
		([a], [b]) => rank(a) - rank(b) || a.localeCompare(b),
	);
}
