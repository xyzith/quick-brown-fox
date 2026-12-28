import type { QuotaWindow } from "@fox/shared";

/**
 * Measures what an account's whole 5-hour window is worth in USD (FOX-196):
 * what its sessions cost, on every runner, over how far that moved the
 * window's use. Recent use weighs most, so a changed limit (another plan, a
 * promotion starting or ending) is followed soon (FOX-209).
 */
export interface AccountUse {
	/** The window last seen, and its use up to which costs are accounted for. */
	window?: { resetsAt: number; utilization: number };
	/** Cost since then that has not moved the use yet. */
	pending: number;
	/** Decayed sums over the rises seen: their cost, and how far the use rose. */
	cost: number;
	rise: number;
	/** `<runner>/<agent>` → the `spent` it last reported. */
	spent: Record<string, number>;
}

export const NO_USE: AccountUse = { pending: 0, cost: 0, rise: 0, spent: {} };

/** A sample weighs half once the use rose this much further. */
const HALF_LIFE = 0.1;
/** Less rise than this says too little: the use moves in whole percents. */
const MIN_RISE = 0.04;

export function measuredTotal(u: AccountUse): number | undefined {
	return u.rise >= MIN_RISE - 1e-9 ? u.cost / u.rise : undefined;
}

/** What `who` (`<runner>/<agent>`) has spent by now, in its own count. */
export function addSpent(
	u: AccountUse,
	who: string,
	spent: number,
): AccountUse {
	const last = u.spent[who];
	if (last === spent) return u;
	// The first report has nothing to compare with; a lower one comes from a
	// runner started again, which counts from 0.
	const more = last === undefined ? 0 : spent > last ? spent - last : spent;
	return {
		...u,
		pending: u.pending + more,
		spent: { ...u.spent, [who]: spent },
	};
}

/** The account's current 5-hour window as reported now. */
export function addWindow(
	u: AccountUse,
	{ resetsAt, utilization }: QuotaWindow,
): AccountUse {
	const window = { resetsAt, utilization };
	// How far the use rose since the old window's last report is not known.
	if (u.window?.resetsAt !== resetsAt) return { ...u, window, pending: 0 };
	const rise = utilization - u.window.utilization;
	// Use only grows within a window: a lower one is an old report, such as an
	// idle runner's, the first to connect after the hub started again.
	if (rise <= 0) return u;
	// A rise no known cost explains (use outside Quick Brown Fox) says nothing.
	if (u.pending === 0) return { ...u, window };
	const decay = 2 ** (-rise / HALF_LIFE);
	return {
		...u,
		window,
		pending: 0,
		cost: u.cost * decay + u.pending,
		rise: u.rise * decay + rise,
	};
}
