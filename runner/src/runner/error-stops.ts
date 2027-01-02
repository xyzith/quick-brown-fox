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

/** Before a message whose claude did not start is sent once more. */
const START_RETRY_MS = 60_000;

/**
 * Turns stopped by an error (FOX-357), and the runner's own messages whose
 * claude did not start (FOX-370): a ticket session goes on once, else the
 * stop is shown.
 */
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

	/** The runner's own message `text` could not be sent. Not awaited, as above. */
	notSent(sessionId: string, text: string, reason: string) {
		void this.#notSent(sessionId, text, reason).catch((e: Error) =>
			this.#r.log(`session ${sessionId}: message not sent: ${e.message}`),
		);
	}

	/**
	 * A ticket session's claude did not start after its worktree setup: `again`
	 * once, then the ticket is blocked, since the session takes no message (FOX-396).
	 */
	notOpened(sessionId: string, reason: string, again: () => Promise<boolean>) {
		setTimeout(
			() =>
				void this.#openAgain(sessionId, reason, again).catch((e: Error) =>
					this.#r.log(
						`session ${sessionId}: start after setup again: ${e.message}`,
					),
				),
			this.#r.o.startRetryMs ?? START_RETRY_MS,
		).unref();
	}

	/**
	 * A ticket session whose claude outlived a runner restart and then ended
	 * badly does not go on by itself. Not awaited, as above.
	 */
	notContinued(sessionId: string, reason: string) {
		void this.#notContinued(sessionId, reason).catch((e: Error) =>
			this.#r.log(`session ${sessionId}: not marked stopped: ${e.message}`),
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
		if (
			!refused &&
			!marked.continued &&
			(await this.#goOn(
				sessionId,
				ERROR_TEXT,
				async () =>
					(await this.#r.sessions.stopOf(sessionId))?.at === marked.stop.at,
				`the session was stopped by an error (${text}); sent it a message to continue by itself, once.`,
			))
		)
			return;
		await this.#show(sessionId);
	}

	async #notContinued(sessionId: string, reason: string) {
		const { sessions } = this.#r;
		// A cancelled ticket's claude is killed too; a hub that is away cannot say.
		const here = await this.#runningTicket(sessionId).then(
			(ticket) => ticket !== undefined,
			() => true,
		);
		if (!here || sessions.state(sessionId) !== "exited") return;
		if (
			!(await sessions.stopOf(sessionId)) &&
			!(await sessions.markStopped(sessionId, reason, true))
		)
			return;
		this.#r.log(`session ${sessionId}: stopped, not continued: ${reason}`);
		await this.#show(sessionId);
	}

	async #show(sessionId: string) {
		void this.#r.tellSession(sessionId);
		// The hub takes a stop only once it has the ticket running.
		await this.#r.starts.startIdle;
		this.publish();
	}

	async #notSent(sessionId: string, text: string, reason: string) {
		const { sessions } = this.#r;
		// Its test job's end wakes it.
		if (this.#r.testJobs.testWaits.ids.includes(sessionId)) return;
		const m = await sessions.authorizedTicketSession(sessionId);
		if (
			!m ||
			!this.#r.used.has(m.authorization) ||
			!(await sessions.mayContinue(sessionId))
		)
			return this.#markUnsent(sessionId, reason);
		// Kept in its meta: a restart before the retry sends it (QuotaWatch.#resumeOneCutOff).
		if (!(await sessions.keepUnsent(sessionId, text))) return;
		setTimeout(
			() =>
				void this.#retry(sessionId, text, reason).catch((e: Error) =>
					this.#r.log(`session ${sessionId}: retry: ${e.message}`),
				),
			this.#r.o.startRetryMs ?? START_RETRY_MS,
		).unref();
	}

	async #retry(sessionId: string, text: string, reason: string) {
		if (this.#r.stopped) return;
		// Gone once another turn began or the session was closed.
		const waits = async () =>
			(await this.#r.sessions.unsentOf(sessionId)) === text;
		if (!(await waits())) return;
		const goesOn = await this.#goOn(
			sessionId,
			text,
			waits,
			`Claude could not be started to continue this session (${reason}); the second try worked and sent it the message.`,
		);
		if (!goesOn) await this.#markUnsent(sessionId, reason);
	}

	async #openAgain(
		sessionId: string,
		reason: string,
		again: () => Promise<boolean>,
	) {
		const ticket = await this.#runningTicket(sessionId);
		// Stopped: the next start sets it up again (QuotaWatch.#resumeOneCutOff).
		if (ticket === undefined || this.#r.stopped) return;
		if (this.#r.restarting || this.#r.holding)
			return this.notOpened(sessionId, reason, again);
		try {
			if (!(await again())) return;
		} catch (e) {
			return this.#blockNotOpened(sessionId, (e as Error).message);
		}
		this.#r.log(`session ${sessionId}: claude started at the second try`);
		await this.#r.runnerNote(
			ticket,
			sessionId,
			`Claude could not be started after the worktree setup (${reason}); the second try worked and it has the ticket.`,
		);
	}

	async #blockNotOpened(sessionId: string, reason: string) {
		// Cancelled or moved away during the second try: not blocked.
		const ticket = await this.#runningTicket(sessionId);
		if (ticket === undefined) return;
		const m = await this.#r.sessions.authorizedTicketSession(sessionId);
		// Not a `blocker`: a refusal keeps what the owner wrote for this start.
		await this.#r.whenHub(() =>
			this.#r.ticketCall(ticket, "runner", "refuse", {
				reason: `Claude could not be started after the worktree setup, twice: ${reason.slice(0, MAX_STOP_REASON)}\nFix that on the runner, then approve the ticket again: it starts in a new session.`,
				text: m?.startText,
			}),
		);
		this.#r.log(
			`session ${sessionId}: claude did not start after the setup, twice; ticket blocked: ${reason}`,
		);
	}

	/** The ticket of an authorized session, if the hub has it running here in this session. */
	async #runningTicket(sessionId: string): Promise<number | undefined> {
		const { sessions } = this.#r;
		const m = await sessions.authorizedTicketSession(sessionId);
		if (!m || !this.#r.used.has(m.authorization)) return;
		await this.#r.starts.startIdle;
		const { ticket } = await this.#r.whenHub(() => this.#r.show(m.ticket));
		if (ticket.status !== "running" || ticket.ranOn !== this.#r.id) return;
		if ((await sessions.ticketSession(m.ticket)) !== sessionId) return;
		return m.ticket;
	}

	async #markUnsent(sessionId: string, reason: string) {
		const text = reason.slice(0, MAX_STOP_REASON);
		if (!(await this.#r.sessions.markStopped(sessionId, text, true))) return;
		this.#r.log(`session ${sessionId}: stopped, claude did not start: ${text}`);
		await this.#show(sessionId);
	}

	/**
	 * Sends the runner's own `text`, under the conditions of a rate limit's
	 * resume; no hub frame can ask for it. `due`: no other turn began
	 * meanwhile. True: the session goes on; a failure is logged.
	 */
	async #goOn(
		sessionId: string,
		text: string,
		due: () => Promise<boolean>,
		note: string,
	) {
		try {
			const { sessions } = this.#r;
			const m = await sessions.authorizedTicketSession(sessionId);
			if (!m || !this.#r.used.has(m.authorization)) return false;
			// A first turn may fail before the hub has the ticket running.
			await this.#r.starts.startIdle;
			const { ticket } = await this.#r.whenHub(() => this.#r.show(m.ticket));
			if (ticket.status !== "running" || ticket.ranOn !== this.#r.id)
				return false;
			if ((await sessions.ticketSession(m.ticket)) !== sessionId) return false;
			if (this.#r.stopped || this.#r.restarting || this.#r.holding)
				return false;
			// The owner's own message came first.
			if (!(await due())) return true;
			await sessions.send(sessionId, text, undefined, undefined, {
				once: true,
			});
			this.#r.log(`session ${sessionId}: continued once after an error`);
			void this.#r.runnerNote(m.ticket, sessionId, note);
			return true;
		} catch (e) {
			this.#r.log(
				`session ${sessionId}: not continued: ${(e as Error).message}`,
			);
			return false;
		}
	}
}
