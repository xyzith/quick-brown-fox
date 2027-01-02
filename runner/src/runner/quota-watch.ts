import {
	hhmm,
	rejectedUntil,
	resultError,
	type Ticket,
	ticketRef,
} from "@fox/shared";
import type { Agent } from "../agents.ts";
import {
	ERROR_TEXT,
	type PendingResume,
	parseRateLimit,
	RESTART_TEXT,
	RESUME_TEXT,
	type Windows,
} from "../quota.ts";
import type { QuotaLog } from "../quota-log.ts";
import type { Runner } from "../runner.ts";
import { isRefusal } from "../sessions.ts";
import { SpendMeter, SpendRates, SpentTotal } from "../spend.ts";
import { HubAway } from "./common.ts";
import type { Stops } from "./stops.ts";

interface CutOff {
	agent?: string;
	asked?: Stops;
	/** Why a claude from before this start ended, shown if it stays so. */
	left?: string;
}

/** Quota gates, what sessions spend, and resuming the turns a limit or a restart cut off. */
export class QuotaWatch {
	readonly #r: Runner;

	constructor(r: Runner) {
		this.#r = r;
	}

	quotaLog!: QuotaLog;
	/** Last quota reports (gate and windows, every agent's) sent to the hub (JSON), to report only changes. */
	#quotaSent = "";
	/** Sessions whose current turn saw a rejected rate limit → its resetsAt (ms). */
	readonly #rejectedTurns = new Map<string, number>();
	/** Sessions whose current turn the owner interrupted: its error result is no rate-limit cut-off. */
	readonly #ownerStopped = new Set<string>();
	/** Sessions whose current turn the safeguards refused. */
	readonly #refused = new Set<string>();
	/**
	 * Ticket sessions to go on with, until looked at → their agent: those
	 * whose turn died before this start (FOX-185), and those a shutdown
	 * stopped or cut off (FOX-262) or an update stopped (FOX-416), `asked`.
	 */
	readonly cutOff = new Map<string, CutOff>();
	/** Rate-limit bookkeeping runs one event at a time, in output order. */
	#quotaChain: Promise<unknown> = Promise.resolve();

	/** Every agent's quota report, as compared to see a change. */
	#quotaKey(): string {
		return JSON.stringify(this.#r.agents.list.map((a) => a.quota.report()));
	}

	readonly #rates = new SpendRates();
	/** Session → the meter of its claude, while that runs. */
	readonly meters = new Map<string, SpendMeter>();
	/** Agent → USD its sessions spent since this runner started (FOX-196). */
	readonly spent = new Map<string, SpentTotal>();
	#spentSent = "";

	#spentKey(): string {
		return JSON.stringify([...this.spent].map(([a, s]) => [a, s.value]));
	}

	/** A status frame goes out now: later changes are compared with this. */
	markSent() {
		this.#quotaSent = this.#quotaKey();
		this.#spentSent = this.#spentKey();
	}

	/** A session's claude started; `cost` is what the session had cost before. */
	onSpawned(sessionId: string, cost: number) {
		this.meters.set(sessionId, new SpendMeter(this.#rates, cost));
	}

	/**
	 * Every session's output passes here, chats' too: the hub sets what an
	 * account's sessions cost against how far its 5-hour use rose.
	 */
	onSpendEvent(sessionId: string, event: unknown) {
		const usd = this.meters.get(sessionId)?.push(event);
		const agent = this.#r.agents.get(this.#r.sessions.agentOf(sessionId))?.id;
		if (!usd || !agent) return;
		// In line with the use reports: one from earlier in the turn goes out first.
		this.quotaLater(async () => {
			const total = this.spent.get(agent) ?? new SpentTotal();
			this.spent.set(agent, total);
			total.add(usd);
			if ((event as { type?: unknown }).type === "result" && !this.#r.stopped)
				this.#r.sendStatus();
		});
	}

	/**
	 * The quota gate (see quota.ts): no new ticket auto-starts while it says
	 * no; a 續工 (FOX-120, the hub's `resume`) only while a window is rejected.
	 */
	quotaOk(resume = false, agent?: string): boolean {
		const g = this.#r.agents.get(agent)?.quota.gate();
		return !!g && (g.ok || (resume && rejectedUntil(g) === undefined));
	}

	quotaLater(f: () => Promise<void>) {
		this.#quotaChain = this.#quotaChain
			.then(f)
			.catch((e) => this.#r.log(`quota: ${(e as Error).message}`));
	}

	/**
	 * Every session's output passes here: rate_limit_event updates the gate;
	 * a turn that saw "rejected" and then ended in an error result is an
	 * interrupted turn.
	 */
	onQuotaEvent(sessionId: string, event: unknown) {
		if (isRefusal(event)) this.#refused.add(sessionId);
		const e = event as {
			type?: string;
			is_error?: boolean;
			subtype?: string;
		} | null;
		if (e?.type !== "rate_limit_event" && e?.type !== "result") return;
		const stopped = e.type === "result" && this.#ownerStopped.delete(sessionId);
		const refused = e.type === "result" && this.#refused.delete(sessionId);
		this.quotaLater(async () => {
			if (e.type === "rate_limit_event") {
				const w = parseRateLimit(e);
				if (!w) return;
				const rejected = Object.values(w)
					.filter((x) => x.status === "rejected")
					.map((x) => x.resetsAt);
				if (rejected.length)
					this.#rejectedTurns.set(sessionId, Math.max(...rejected));
				const a = this.#r.agents.get(this.#r.sessions.agentOf(sessionId));
				if (a) return this.observeQuota(a, sessionId, w);
				return;
			}
			const at = this.#rejectedTurns.get(sessionId);
			this.#rejectedTurns.delete(sessionId);
			const error = resultError(e);
			if (stopped || (error === undefined && !refused)) return;
			if (
				at !== undefined &&
				error !== undefined &&
				(await this.#interrupted(sessionId, at))
			)
				return;
			this.#r.errorStops.stopped(sessionId, { reason: error, refused });
		});
	}

	/** Windows from a session's (or the probe's) rate_limit_event: stored, logged, reported. */
	async observeQuota(a: Agent, source: string, w: Windows) {
		await a.quota.observe(w);
		// The log measures what claude's windows are worth in tokens.
		if (a.kind === "claude")
			await this.quotaLog
				.observe(Date.now(), source, w)
				.catch((e) => this.#r.log(`quota log: ${(e as Error).message}`));
		await this.#quotaChanged();
	}

	/**
	 * The owner stops `id`'s turn: marked before the write, so the turn's
	 * result finds it and it never counts as a rate-limit cut to resume; kept
	 * when claude is slow to answer (it may still stop the turn).
	 */
	async ownerInterrupt(id: string): Promise<boolean> {
		this.#ownerStopped.add(id);
		return this.#r.sessions.interrupt(id).catch((e) => {
			this.#ownerStopped.delete(id);
			throw e;
		});
	}

	/** claude exited mid-turn after a rejected rate limit: also interrupted. `cut`: how it exited, when that cut off a turn. */
	onQuotaExit(sessionId: string, cut?: string) {
		const stopped = this.#ownerStopped.delete(sessionId);
		const refused = this.#refused.delete(sessionId);
		this.quotaLater(async () => {
			const at = this.#rejectedTurns.get(sessionId);
			this.#rejectedTurns.delete(sessionId);
			if (stopped) return;
			if (at !== undefined && (await this.#interrupted(sessionId, at))) return;
			if (cut)
				this.#r.errorStops.stopped(sessionId, {
					reason: cut,
					refused,
					exited: true,
				});
		});
		this.meters.delete(sessionId);
	}

	/**
	 * Only a ticket session this runner started with a verified authorization
	 * is resumed, with RESUME_TEXT, at the limit's reset. Decided here from
	 * claude's own output; no hub frame can ask for it. False: no resume.
	 */
	async #interrupted(sessionId: string, at: number): Promise<boolean> {
		const m = await this.#r.sessions.authorizedTicketSession(sessionId);
		if (!m || !this.#r.used.has(m.authorization)) {
			this.#r.log(
				`session ${sessionId}: turn cut off by the rate limit; not a ticket session started with an authorization, so no auto-resume`,
			);
			return false;
		}
		const a = this.#r.agents.get(this.#r.sessions.agentOf(sessionId));
		if (!a) {
			this.#r.log(
				`session ${sessionId}: turn cut off by the rate limit; its agent is gone, so no auto-resume`,
			);
			return false;
		}
		await a.quota.addResume({ sessionId, ...m, at });
		this.#r.log(
			`session ${sessionId}: turn cut off by the rate limit; resuming at ${new Date(at).toISOString()}`,
		);
		await this.#quotaChanged();
		// FOX-173: nothing to do until the reset; #resume's send resumes it.
		void this.#r.closings.closeIdle(sessionId);
		return true;
	}

	/** Looks at due resumes and the gate, in line with the rate-limit events. */
	look() {
		this.quotaLater(() => this.#onQuotaTimer());
	}

	async #onQuotaTimer() {
		// Preparing for a shutdown or an update: they wait for its end.
		for (const a of this.#r.holding ? [] : [...this.#r.agents.list]) {
			for (const r of await a.quota.takeDue())
				await this.#resume(r, `quota reset at ${hhmm(r.at)}`);
			// Only once its thresholds are known: from the hub, by account.
			if (this.#r.hubState === "paired" && a.login.account)
				for (const r of await a.quota.takeAllowed())
					await this.#resume(r, "the quota allows it again");
		}
		await this.#resumeCutOff();
		await this.#quotaChanged();
		if (!this.#r.stopped && this.#spentKey() !== this.#spentSent)
			this.#r.sendStatus();
		await this.#r.reports.reportOpenCosts();
	}

	/**
	 * FOX-185: goes on with the sessions this start found cut off mid-turn,
	 * under #interrupted's conditions, once the hub says their ticket still
	 * runs here. Each is looked at once; with auto-start paused, none is.
	 * One cut off in its worktree setup (FOX-389) takes no message from the
	 * owner, so it waits for auto-start and for the quota gate instead.
	 * FOX-262, FOX-416: also with those a shutdown or an update stopped,
	 * paused or not; while preparing for one, all wait.
	 */
	async #resumeCutOff() {
		if (this.#r.holding) return;
		for (const [id, c] of [...this.cutOff]) {
			if (!this.#r.autoStart) {
				if (await this.#r.sessions.setupCutOff(id)) continue;
				if (!c.asked) {
					this.cutOff.delete(id);
					if (c.left) this.#r.errorStops.notContinued(id, c.left);
					continue;
				}
			}
			// Not now (hub away, about to restart): the next look.
			if (
				this.#r.stopped ||
				this.#r.restarting ||
				this.#r.hubState !== "paired"
			)
				return;
			try {
				if (!(await this.#resumeOneCutOff(id, c))) continue;
			} catch (e) {
				if (e instanceof HubAway) return;
				this.#r.log(`resume ${id} after a restart: ${(e as Error).message}`);
				if (c.left) this.#r.errorStops.notContinued(id, c.left);
			}
			this.cutOff.delete(id);
			await this.#r.shutdown.wentOn(id);
			await this.#r.update.wentOn(id);
		}
	}

	/** False: not decided yet, look again. */
	async #resumeOneCutOff(
		sessionId: string,
		{ agent, asked, left }: CutOff,
	): Promise<boolean> {
		const m = await this.#r.sessions.authorizedTicketSession(sessionId);
		if (!m || !this.#r.used.has(m.authorization)) return true;
		// Stopped by an error: it stays so once its one time is used (FOX-357).
		const stop = await this.#r.sessions.stopOf(sessionId);
		if (stop && !(await this.#r.sessions.mayContinue(sessionId))) {
			if (left) this.#r.errorStops.notContinued(sessionId, left);
			return true;
		}
		// Its test job's end wakes it (testJobs.#wakeTestWait).
		if (this.#r.testJobs.testWaits.ids.includes(sessionId)) return true;
		const { ticket } = (await this.#r.ticketCall(
			m.ticket,
			sessionId,
			"show",
			{},
		)) as { ticket: Ticket };
		if (ticket.status !== "running" || ticket.ranOn !== this.#r.id) return true;
		// A ticket start (it may be this session's) or a restart began meanwhile.
		if (this.#r.starts.starting || this.#r.restarting) return false;
		// One asked to stop may still be idle, or in the turn it will stop.
		if (!asked && this.#r.sessions.state(sessionId) !== "exited") return true;
		// That start made its ticket a new session.
		if ((await this.#r.sessions.ticketSession(m.ticket)) !== sessionId)
			return true;
		const quota = this.#r.agents.get(agent)?.quota;
		if (!quota) throw new Error("its agent is gone");
		// Cut off by the rate limit before the restart: it has its resume.
		if (quota.resumes.some((r) => r.sessionId === sessionId)) return true;
		if (await this.#r.sessions.setupCutOff(sessionId)) {
			if (!quota.gate().ok) return false;
			await this.#r.sessions.setUpAgain(sessionId);
			this.#r.log(
				`setting up ${sessionId} (ticket ${ticketRef(m.ticket)}) again, cut off by a restart`,
			);
			void this.#r.runnerNote(
				m.ticket,
				sessionId,
				"the runner restarted while this session's worktree was being set up, before claude started; setting it up again, then claude starts with the ticket.",
			);
			return true;
		}
		const unsent = await this.#r.sessions.unsentOf(sessionId);
		const once = Boolean(stop || unsent);
		const why = asked
			? `stopped for ${asked.stoppedFor}`
			: stop || unsent
				? "stopped by an error before a restart"
				: "cut off by a restart";
		const gate = quota.gate();
		if (!gate.ok && gate.resetsAt !== undefined) {
			if (once) await this.#r.sessions.markContinued(sessionId);
			await quota.addResume({
				sessionId,
				...m,
				at: gate.resetsAt,
				cutOff: true,
			});
			if (stop) await this.#r.sessions.clearStopped(sessionId);
			this.#r.log(
				`session ${sessionId}: ${why}, quota low; resuming at ${new Date(gate.resetsAt).toISOString()}`,
			);
			return true;
		}
		const text =
			unsent ?? asked?.goOnText ?? (stop ? ERROR_TEXT : RESTART_TEXT);
		// Nothing used up: the next start finds it again.
		if (this.#r.stopped) return false;
		try {
			await this.#r.sessions.send(sessionId, text, undefined, undefined, {
				once,
			});
		} catch (e) {
			const reason = (e as Error).message;
			this.#r.log(`resume ${sessionId} after a restart: ${reason}`);
			this.#r.errorStops.notSent(sessionId, text, reason);
			return true;
		}
		this.#r.log(`resumed ${sessionId} (ticket ${ticketRef(m.ticket)}), ${why}`);
		void this.#r.runnerNote(
			m.ticket,
			sessionId,
			asked
				? `${asked.over} is over (or was called off); sent this session a message to continue by itself${stop ? `, once: an error had stopped it (${stop.reason})` : ""}.`
				: unsent
					? "claude could not be started to continue this session before the runner restarted; sent it that message now."
					: stop
						? `the session was stopped by an error (${stop.reason}) before the runner restarted; sent it a message to continue by itself, once.`
						: "the runner restarted and had cut this session off mid-turn; sent it a message to continue by itself.",
		);
		return true;
	}

	async #resume(r: PendingResume, why: string) {
		try {
			await this.#r.sessions.send(r.sessionId, RESUME_TEXT);
			this.#r.log(
				`resumed manager ${r.sessionId} (ticket ${ticketRef(r.ticket)})`,
			);
		} catch (e) {
			const reason = (e as Error).message;
			this.#r.log(`resume ${r.sessionId}: ${reason}`);
			this.#r.errorStops.notSent(r.sessionId, RESUME_TEXT, reason);
			return;
		}
		// Not awaited: a slow hub must not hold up the next quota event.
		void this.#r.runnerNote(
			r.ticket,
			r.sessionId,
			`${why}; sent the session the resume message by itself.`,
		);
	}

	/** Tell the hub if the gate or a window changed. */
	async #quotaChanged() {
		if (this.#r.stopped) return;
		if (this.#quotaKey() !== this.#quotaSent) this.#r.statusChanged();
	}
}
