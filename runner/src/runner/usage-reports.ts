import { ticketRef } from "@fox/shared";
import type { Runner } from "../runner.ts";

/** What tickets and planners cost, reported to the hub. */
export class UsageReports {
	readonly #r: Runner;

	constructor(r: Runner) {
		this.#r = r;
	}

	async sessionCost(sessionId: string) {
		const t = await this.#r.sessions.ticketOf(sessionId);
		if (t) this.reportCost(t, sessionId);
		else if (await this.#r.sessions.isPlanner(sessionId))
			this.reportPlanner(sessionId);
	}

	#reportBusy = new Set<string>();
	#reportAgain = new Set<string>();
	/**
	 * Runs `send` for `key` one at a time; a request while one runs makes
	 * it run once more after, so the latest state always goes out.
	 */
	async #latestWins(key: string, send: () => Promise<unknown>) {
		if (this.#reportBusy.has(key)) {
			this.#reportAgain.add(key);
			return;
		}
		this.#reportBusy.add(key);
		try {
			do {
				this.#reportAgain.delete(key);
				await send();
			} while (this.#reportAgain.has(key));
		} catch (e) {
			this.#r.log(`${key}: ${(e as Error).message}`);
		} finally {
			this.#reportBusy.delete(key);
			this.#reportAgain.delete(key);
		}
	}

	/**
	 * Sends the ticket's whole cost and tokens on this runner, with each
	 * session's share (display only, FOX-98). Absolute and recomputed from
	 * out.jsonl, so nothing is counted twice.
	 */
	reportCost(ticket: number, session: string) {
		this.#costDue.add(ticket);
		void this.#sendCost(ticket, session);
	}

	#round?: ReadonlyMap<number, readonly string[]>;
	/**
	 * Reports every ticket of `ids` (ticket → its sessions), one at a time:
	 * all at once, session.list waits for them. Ends with the connection.
	 */
	async reportCosts(ids: ReadonlyMap<number, readonly string[]>) {
		this.#round = ids;
		for (const t of ids.keys()) this.#costDue.add(t);
		for (const [t, known] of ids) {
			if (this.#round !== ids || this.#r.hubState !== "paired") return;
			// Not due: sent since, maybe with a session `ids` does not have.
			if (this.#costDue.has(t)) await this.#sendCost(t, "runner", known);
		}
	}

	/**
	 * The one sender of a ticket's cost: its ended turns' and the open part of
	 * those in flight. #latestWins may run it again for a later call, so it
	 * reads what is due when it runs. out.jsonl is read only when a turn ended.
	 */
	#sendCost(ticket: number, session: string, known?: readonly string[]) {
		return this.#latestWins(`ticket ${ticketRef(ticket)} cost`, async () => {
			const due = this.#costDue.delete(ticket);
			let ended = this.#endedCost.get(ticket);
			let usage = {};
			if (due || ended === undefined) {
				const u = await this.#r.sessions.ticketUsage(ticket, known);
				known = undefined;
				// All deleted since they were listed: the hub keeps what it has.
				if (!u.sessions.length) return;
				this.#endedCost.set(ticket, u.usd);
				ended = u.usd;
				usage = u;
			}
			const open = (await this.#openCosts()).get(ticket)?.usd ?? 0;
			await this.#r.ticketCall(ticket, session, "cost", {
				...usage,
				usd: ended + open,
			});
		});
	}

	/** Tickets with a turn ended since their usage was last read. */
	readonly #costDue = new Set<number>();
	/** Ticket → what its ended turns cost, as last read from out.jsonl. */
	readonly #endedCost = new Map<number, number>();
	/** Ticket → the cost last sent while a turn ran. */
	readonly #openSent = new Map<number, number>();

	/** The tickets with a turn in flight → its estimated cost, and a session running one. */
	async #openCosts(): Promise<Map<number, { usd: number; session: string }>> {
		const out = new Map<number, { usd: number; session: string }>();
		for (const [session, meter] of [...this.#r.quotaWatch.meters]) {
			if (!meter.open) continue;
			const ticket = await this.#r.sessions.ticketOf(session);
			if (ticket)
				out.set(ticket, {
					usd: (out.get(ticket)?.usd ?? 0) + meter.open,
					session,
				});
		}
		return out;
	}

	/**
	 * A ticket session's turn runs for hours and claude says its cost only
	 * at the end; the hub's start check needs what it spent so far (FOX-196).
	 */
	async reportOpenCosts() {
		if (this.#r.hubSaid !== "paired") return;
		for (const [ticket, { usd: open, session }] of await this.#openCosts()) {
			if (this.#openSent.get(ticket) === open) continue;
			this.#openSent.set(ticket, open);
			void this.#sendCost(ticket, session);
		}
	}

	/** Planners whose usage the hub has not taken yet → their last turn's end (memory only). */
	plannersUnsent = new Map<string, string>();
	/**
	 * Sends a planner's absolute cost and tokens, as of its turn that just
	 * ended (FOX-98). One the hub did not take (away, not paired) is sent
	 * again on the next paired connect, with that turn's end as its time.
	 */
	reportPlanner(id: string, at = new Date().toISOString()) {
		this.plannersUnsent.set(id, at);
		void this.#latestWins(`planner ${id} usage`, async () => {
			const at = this.plannersUnsent.get(id);
			if (!at || this.#r.hubSaid !== "paired") return;
			const u = await this.#r.sessions.usage(id);
			await this.#r.ticketCall(undefined, id, "planner.usage", { ...u, at });
			if (this.plannersUnsent.get(id) === at) this.plannersUnsent.delete(id);
		});
	}
}
