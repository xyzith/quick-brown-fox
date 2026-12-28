import { MAX_FRAME, type TicketEvent } from "@fox/shared";

/**
 * Room left in a frame for the `ticket.result` shell around a result
 * (`{"t":"ticket.result","rid":…,"ok":true,"result":…}`).
 */
export const FRAME_SHELL = 10_000;
/** Largest show answer (JSON chars) that still fits one frame. */
export const SHOW_BUDGET = MAX_FRAME - FRAME_SHELL;
/** An over-budget show cuts each event's text to this many chars. */
export const SHOW_EVENT_TEXT = 2000;

/** A show event as sent: cut ones say so and keep their full length. */
export type ShownEvent = TicketEvent & {
	truncated?: true;
	textLength?: number;
};

export interface ShowAnswer {
	ticket: unknown;
	events: ShownEvent[];
	omittedEvents?: number;
	[k: string]: unknown;
}

/**
 * FOX-119: a `show` answer that fits SHOW_BUDGET. Within it, as it is;
 * else each event's text cut to SHOW_EVENT_TEXT, and if still over,
 * the oldest events left out (`omittedEvents`). Events alone are cut:
 * a ticket too big by itself stays so, and the relay refuses it.
 */
export function fitShow(answer: ShowAnswer, budget = SHOW_BUDGET): ShowAnswer {
	if (JSON.stringify(answer).length <= budget) return answer;
	const events = answer.events.map(
		(e): ShownEvent =>
			e.text.length > SHOW_EVENT_TEXT
				? {
						...e,
						text: e.text.slice(0, SHOW_EVENT_TEXT),
						truncated: true,
						textLength: e.text.length,
					}
				: e,
	);
	const cut = { ...answer, events };
	if (JSON.stringify(cut).length <= budget) return cut;
	// Keep the newest events that fit next to the rest of the answer.
	let room =
		budget -
		JSON.stringify({ ...answer, events: [], omittedEvents: events.length })
			.length;
	let keep = 0;
	for (let i = events.length - 1; i >= 0; i--) {
		room -= JSON.stringify(events[i]).length + 1;
		if (room < 0) break;
		keep++;
	}
	return {
		...answer,
		events: events.slice(events.length - keep),
		omittedEvents: events.length - keep,
	};
}
