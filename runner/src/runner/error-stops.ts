import { MAX_STOP_REASON } from "@fox/shared";
import { ERROR_TEXT } from "../quota.ts";
import type { Runner } from "../runner.ts";

interface StoppedTurn {
	/** Absent: the safeguards refused it and claude gave no error. */
	reason?: string;
	/** Claude's safeguards refused it: going on would only be refused again. */
	refused?: boolean;
	/** claude is gone, no `result` came. */
	exited?: boolean;
}

/** Turns stopped by an error (FOX-357): a ticket session goes on once, else the stop is shown. */
export class ErrorStops {
	readonly #r: Runner;

	constructor(r: Runner) {
		this.#r = r;
	}

	#published: Promise<unknown> = Promise.resolve();

	/** Not awaited: a slow hub must not hold up the next quota event. */
	stopped(sessionId: string, turn: StoppedTurn) {
		void this.#stopped(sessionId, turn).catch((e: Error) =>
			this.#r.log(`session ${sessionId}: error stop: ${e.message}`),
		);
	}

	/** Every stopped ticket session of this runner, told to the hub; again on each connect. */
	publish() {
		this.#published = this.#published
			.then(async () => {
				if (this.#r.hubState !== "paired") return;
				const stops = await this.#r.sessions.ticketStops();
				await this.#r.ticketCall(undefined, "runner", "session.stops", {
					stops,
				});
			})
			.catch((e: Error) => this.#r.log(`session.stops: ${e.message}`));
	}

	async #stopped(sessionId: string, { reason, refused, exited }: StoppedTurn) {
		// Its test job's end wakes it.
		if (this.#r.testJobs.testWaits.ids.includes(sessionId)) return;
		const text = (reason ?? "Claude's safeguards refused this message").slice(
			0,
			MAX_STOP_REASON,
		);
		const marked = await this.#r.sessions.markStopped(
			sessionId,
			text,
			!!exited,
		);
		if (!marked) return;
		this.#r.log(`session ${sessionId}: stopped by an error: ${text}`);
		if (!refused && !marked.continued)
			try {
				if (await this.#goOn(sessionId, marked.stop.at, text)) return;
			} catch (e) {
				this.#r.log(
					`session ${sessionId}: not continued: ${(e as Error).message}`,
				);
			}
		void this.#r.broadcast("session.state", { sessionId });
		// The hub takes a stop only once it has the ticket running.
		await this.#r.starts.startIdle;
		this.publish();
	}

	/**
	 * Sends the built-in ERROR_TEXT, under the conditions of a rate limit's
	 * resume; no hub frame can ask for it. True: the session goes on.
	 */
	async #goOn(sessionId: string, at: string, reason: string) {
		const { sessions } = this.#r;
		const m = await sessions.authorizedTicketSession(sessionId);
		if (!m || !this.#r.used.has(m.authorization)) return false;
		// A first turn may fail before the hub has the ticket running.
		await this.#r.starts.startIdle;
		const { ticket } = await this.#r.whenHub(() => this.#r.show(m.ticket));
		if (ticket.status !== "running" || ticket.ranOn !== this.#r.id)
			return false;
		if ((await sessions.ticketSession(m.ticket)) !== sessionId) return false;
		if (this.#r.stopped || this.#r.restarting || this.#r.shutdown.preparing)
			return false;
		// The owner's own message came first.
		if ((await sessions.stopOf(sessionId))?.at !== at) return true;
		await sessions.markContinued(sessionId);
		await sessions.send(sessionId, ERROR_TEXT);
		this.#r.log(`session ${sessionId}: continued once after an error`);
		void this.#r.runnerNote(
			m.ticket,
			sessionId,
			`the session was stopped by an error (${reason}); sent it a message to continue by itself, once.`,
		);
		return true;
	}
}
