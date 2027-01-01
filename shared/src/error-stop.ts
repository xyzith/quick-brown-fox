/** A session's turn ended in an error, or its claude exited in it, and nothing goes on by itself (FOX-357). */
export interface ErrorStop {
	/** The error in claude's or the runner's words. */
	reason: string;
	/** ISO, the runner's clock. */
	at: string;
}

/** The mark on a ticket: which session stopped. */
export interface SessionStop extends ErrorStop {
	sessionId: string;
}

/** The stop of a ticket's session, as its runner tells the hub. */
export interface TicketStop extends SessionStop {
	ticket: number;
}

export const MAX_STOP_REASON = 500;
const MAX_STOPS = 200;

/** Why a `result` line failed; undefined when the turn ended well. */
export function resultError(event: unknown): string | undefined {
	const e = event as {
		subtype?: unknown;
		is_error?: unknown;
		result?: unknown;
		errors?: unknown;
	} | null;
	if (e?.subtype === "success" && e.is_error !== true) return undefined;
	if (typeof e?.result === "string" && e.result.trim()) return e.result.trim();
	const errors = Array.isArray(e?.errors)
		? e.errors
				.filter((x) => typeof x === "string")
				.join("\n")
				.trim()
		: "";
	if (errors) return errors;
	return typeof e?.subtype === "string" && e.subtype !== "success"
		? e.subtype
		: "Claude reported an error without a message";
}

const isText = (v: unknown, max: number): v is string =>
	typeof v === "string" && v.length > 0 && v.length <= max;

/** The `stops` of a runner's `session.stops`; undefined when malformed. */
export function parseTicketStops(v: unknown): TicketStop[] | undefined {
	if (!Array.isArray(v) || v.length > MAX_STOPS) return undefined;
	const out: TicketStop[] = [];
	for (const s of v as Partial<TicketStop>[]) {
		if (
			!Number.isInteger(s?.ticket) ||
			!isText(s.sessionId, 100) ||
			!isText(s.reason, MAX_STOP_REASON) ||
			!isText(s.at, 40) ||
			Number.isNaN(Date.parse(s.at))
		)
			return undefined;
		out.push({
			ticket: s.ticket as number,
			sessionId: s.sessionId,
			reason: s.reason,
			at: s.at,
		});
	}
	return out;
}
