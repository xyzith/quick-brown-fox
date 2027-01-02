import type { TicketRow, Weight } from "./tickets.ts";

/**
 * What a ticket is expected to use (FOX-196): its booking, in USD at API
 * prices, so it means the same on every account. The start estimate
 * (`startBlock`) turns it into a share of the account's 5-hour total.
 * Without an edit it follows history: the median cost of
 * the last done tickets like it (FOX-209).
 */

/** A booking the planner or the owner set over the history's. */
export interface Booking {
	usd: number;
	by: "planner" | "owner";
	/** Why the planner changed it. */
	reason?: string;
}

/** What history says: the median cost of the last `tickets` done tickets. */
export interface BookingBaseline {
	usd: number;
	tickets: number;
	/** Which done tickets: like it in weight and criteria count, in weight, or all. */
	basis: "class" | "weight" | "all";
}

/** A done ticket, as far as the baseline needs it. */
export interface BookingHistory {
	weight: Weight;
	criteria: number;
	usd: number;
}

/** Fewer done tickets than this say too little: a wider group is taken. */
export const MIN_BOOKING_HISTORY = 5;
/** Only this many, the last done, count: costs change over time (FOX-209). */
export const MAX_BOOKING_HISTORY = 10;
export const BOOKING_REASON_MAX = 500;
/** The most a booking or a 5-hour total may be, in USD. */
export const USD_MAX = 100_000;

/** An amount the owner or a planner may set. */
export const isUsd = (v: unknown): v is number =>
	typeof v === "number" && Number.isFinite(v) && v > 0 && v <= USD_MAX;

/** Criteria-count class: 1–4, 5–7, 8+. */
const sizeClass = (criteria: number) =>
	criteria <= 4 ? 0 : criteria <= 7 ? 1 : 2;

function median(sorted: readonly number[]): number {
	const mid = sorted.length >> 1;
	const hi = sorted[mid] ?? 0;
	return sorted.length % 2 ? hi : ((sorted[mid - 1] ?? 0) + hi) / 2;
}

/**
 * The baseline of a ticket of `weight` with `criteria` criteria; none without
 * any history. `history` is in the order the tickets were done, last first.
 */
export function bookingBaseline(
	history: readonly BookingHistory[],
	weight: Weight,
	criteria: number,
): BookingBaseline | undefined {
	const same = history.filter((h) => h.weight === weight);
	const alike = same.filter(
		(h) => sizeClass(h.criteria) === sizeClass(criteria),
	);
	const [basis, group] =
		alike.length >= MIN_BOOKING_HISTORY
			? (["class", alike] as const)
			: same.length >= MIN_BOOKING_HISTORY
				? (["weight", same] as const)
				: (["all", history] as const);
	if (!group.length) return undefined;
	const recent = group.slice(0, MAX_BOOKING_HISTORY);
	const usd = median(recent.map((h) => h.usd).sort((a, b) => a - b));
	return { usd, tickets: recent.length, basis };
}

/** The booking in force: the one set, else the history's; none without either. */
export const bookingUsd = (
	t: Pick<TicketRow, "booking" | "bookingBaseline">,
): number | undefined => t.booking?.usd ?? t.bookingBaseline?.usd;

/**
 * A draft's booking against one 5-hour total (FOX-198), as `ticket draft
 * create|update` prints it: `percent` of the total, and `tooBig` when it is
 * more than all of it. `unknown` says why it cannot be judged.
 */
export type BookingSize =
	| { usd: number; totalUsd: number; percent: number; tooBig: boolean }
	| { unknown: string };

/** The size of a booking of `usd`; `totalUsd` = the biggest 5-hour total that can take it. */
export function bookingSize(
	usd: number | undefined,
	totalUsd: number | undefined,
): BookingSize {
	if (totalUsd === undefined)
		return {
			unknown:
				"The size cannot be judged: no account that can take this repo has a known 5-hour total",
		};
	if (usd === undefined)
		return {
			unknown:
				"The size cannot be judged: the draft has no booking, and no finished ticket gives a baseline",
		};
	return {
		usd,
		totalUsd,
		percent: Math.round((usd / totalUsd) * 1000) / 10,
		tooBig: usd > totalUsd,
	};
}

/** An amount as every text shows it: $2.37. */
export const usdText = (usd: number) => `$${usd.toFixed(2)}`;
