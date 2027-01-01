import {
	parseTicketId,
	type SessionArchive,
	type SessionArchived,
	type SessionInfo,
	type TicketSummary,
	ticketRef,
} from "@fox/shared";
import { deleteSyncBranch } from "../accept.ts";
import type { Runner } from "../runner.ts";
import type { IdSetFile } from "../store.ts";
import { hasSyncRemote, SYNC_REMOTE } from "../sync.ts";

/** Closing and archiving sessions: by hand, once idle, a planner that is done, a ticket cancelled or moved away. */
export class SessionClosings {
	readonly #r: Runner;

	constructor(r: Runner) {
		this.#r = r;
	}

	/** Closed planners the hub has not heard of yet (sent again on connect). */
	closedPlanners!: IdSetFile;
	/** Sessions to interrupt and close (session.close interrupt). */
	closeLater!: IdSetFile;
	/** Sessions an interrupt-and-close loop runs for now (one each). */
	readonly #closing = new Set<string>();

	/**
	 * FOX-65: ticket `id` is another runner's now (the owner reassigned it):
	 * close every session of it here that the hub's handover lists, or
	 * all of them once it left this runner, and remove their worktrees and
	 * branches whatever is in them. A ticket still this runner's keeps its
	 * sessions since the handover.
	 */
	async dropIfMoved(id: number) {
		const t = await this.#r.show(id).then(
			(r) => r.ticket,
			(e: Error) => {
				this.#r.log(`ticket ${ticketRef(id)}: ${e.message}`);
				return undefined;
			},
		);
		// Only an owner's reassign moves a ticket (ranOn never changes
		// otherwise): without a handover nothing here is discarded.
		if (!t?.handover) return;
		// Which runner this is not known (the hub named no id): discard nothing.
		if (!this.#r.id) return;
		const gone = t.ranOn !== this.#r.id;
		const old = t.handover.sessions;
		for (const sid of await this.#r.sessions.ticketSessions(id)) {
			if (!gone && !old.includes(sid)) continue;
			await this.#r.sessions.discard(sid).then(
				() =>
					this.#r.log(
						`ticket ${ticketRef(id)}: closed ${sid} (now on ${t.ranOn})`,
					),
				(e: Error) =>
					this.#r.log(`ticket ${ticketRef(id)}: discard ${sid}: ${e.message}`),
			);
		}
	}

	/** The ids of every ticket the hub has cancelled (none if it does not answer). */
	async cancelledTickets(): Promise<Set<number>> {
		const rows = await this.#r
			.ticketCall(undefined, "runner", "list", {
				repo: "all",
				status: ["cancelled"],
			})
			.catch((e: Error) => {
				this.#r.log(`cancelled tickets: ${e.message}`);
				return [];
			});
		return new Set(
			(Array.isArray(rows) ? (rows as TicketSummary[]) : [])
				.map((r) => parseTicketId(r.id))
				.filter((id) => id !== undefined),
		);
	}

	/** Tickets being cleaned up after a cancel (FOX-102). */
	readonly #cancelCleaning = new Set<number>();

	/**
	 * FOX-102: ticket `id` was cancelled (the hub's hint, or found on
	 * connect): if the hub has it cancelled, end every session of it here
	 * (workers too, mid-turn or not), remove their worktrees and branches
	 * whatever is in them, delete its handed-in branch on fox-sync if it ran
	 * here, archive the sessions and write what came of it in its log. A
	 * failed step does not stop the others.
	 */
	async cleanUpCancelled(id: number) {
		if (this.#cancelCleaning.has(id)) return;
		this.#cancelCleaning.add(id);
		try {
			const t = (await this.#r.show(id)).ticket;
			if (t.status !== "cancelled") return;
			const done: string[] = [];
			const failed: string[] = [];
			const sids = await this.#r.sessions.ticketSessions(id);
			const removed: string[] = [];
			for (const sid of sids)
				await this.#r.sessions.discard(sid).then(
					() => removed.push(`fox/${sid.slice(0, 8)}`),
					(e: Error) =>
						failed.push(`discard session ${sid} failed: ${e.message}`),
				);
			if (removed.length)
				done.push(
					`stopped the sessions and removed their worktrees and branches (${removed.join(", ")})`,
				);
			const branch = t.delivery?.branch;
			// Only a ticket's own branch: an old manager's hand-in may name
			// the base itself. nh/ is what they were called before FOX-172.
			if (branch && !/^(fox|nh)\//.test(branch))
				failed.push(
					`delete ${branch} from ${SYNC_REMOTE}: not a ticket branch (fox/…), left alone`,
				);
			else if (branch && t.ranOn === this.#r.id) {
				const repo = this.#r.repos.dir(t.repo);
				const why = (await hasSyncRemote(repo))
					? await deleteSyncBranch(repo, branch).catch((e: Error) => e.message)
					: `${repo} has no ${SYNC_REMOTE} remote`;
				if (why)
					failed.push(`delete ${branch} from ${SYNC_REMOTE} failed: ${why}`);
				else done.push(`deleted ${branch} from ${SYNC_REMOTE}`);
			}
			if (sids.length) {
				const at = new Date().toISOString();
				for (const sid of sids)
					await this.#r.sessions.setArchived(sid, at).then(
						() => this.#r.broadcast("session.state", { sessionId: sid }),
						(e: Error) =>
							failed.push(`archive session ${sid} failed: ${e.message}`),
					);
				done.push(`archived ${sids.length} session(s)`);
			}
			const text = failed.length
				? `Cleanup incomplete: ${failed.join("; ")}${done.length ? `. Done: ${done.join("; ")}` : ""}`
				: `Cleanup done: ${done.join("; ") || "nothing was left here"}`;
			this.#r.log(`ticket ${ticketRef(id)}: ${text}`);
			await this.#r.ticketCallPatient(id, "cleanup", { text });
		} catch (e) {
			this.#r.log(`ticket ${ticketRef(id)}: cleanup: ${(e as Error).message}`);
		} finally {
			this.#cancelCleaning.delete(id);
		}
	}

	#saveFailed = (e: Error) => this.#r.log(`runner state: ${e.message}`);

	/**
	 * A followup the planner was planning can be converted again (the hub's
	 * call). Kept on disk until the hub takes it (it never refuses one: any
	 * error is sent again on the next paired connect).
	 */
	plannerClosed(id: string) {
		this.closedPlanners.add(id).catch(this.#saveFailed);
		// Until paired the hub refuses ticket ops; the paired handshake resends.
		if (this.#r.hubSaid !== "paired") return;
		this.#r.ticketCall(undefined, id, "planner.closed", {}).then(
			() => this.closedPlanners.delete(id).catch(this.#saveFailed),
			(e: Error) =>
				this.#r.log(`planner ${id} closed, hub not told yet: ${e.message}`),
		);
	}

	/** session.close; a planner's close is reported to the hub. */
	async close(id: string) {
		const planner = await this.#r.sessions.isPlanner(id);
		const r = await this.#r.sessions.close(id);
		if (planner) this.plannerClosed(id);
		return r;
	}

	/** Planners to look at again (closePlanned) once their turn ends. */
	planned = new Set<string>();
	/**
	 * FOX-195: planner `id` had a draft approved or cancelled. Ends its claude
	 * when the hub has no draft of it left, like session.close; mid-turn (or
	 * asking the owner) it waits for that turn's end, whose own new drafts
	 * then count.
	 */
	async closePlanned(id: string) {
		this.planned.delete(id);
		if (!(await this.#r.sessions.isPlanner(id))) return;
		try {
			if (this.#r.sessions.state(id) === "idle") {
				const { open } = (await this.#r.ticketCall(
					undefined,
					id,
					"planner.drafts",
					{},
				)) as { open: number };
				if (open) return;
				// closeIdle, not close: a message sent meanwhile resumes it.
				if (await this.#r.sessions.closeIdle(id)) {
					this.#r.log(`planner ${id} closed: no draft left`);
					await this.#r.sessions.clearStopped(id);
					return this.plannerClosed(id);
				}
			}
			// A turn runs or is about to (a message sent mid-turn, not begun yet).
			if (this.#r.sessions.state(id) !== "exited") this.planned.add(id);
		} catch (e) {
			this.#r.log(`close planner ${id}: ${(e as Error).message}`);
		}
	}

	/**
	 * 封存 `id` (a manager with its workers not archived yet): all of them
	 * must be without a claude, else nothing is done; each is closed
	 * (planners tell the hub; a ticket session keeps its worktree), workers
	 * first, then all are marked with one archivedAt. `restore` brings back
	 * `id` and the workers that carry that same archivedAt.
	 */
	async archive({
		sessionId,
		restore,
	}: SessionArchive): Promise<SessionArchived> {
		const all = await this.#r.sessions.list();
		const self = all.find((s) => s.sessionId === sessionId);
		if (!self) throw new Error(`no such session: ${sessionId}`);
		const workers = all.filter((s) => s.parent === sessionId);
		const name = (s: SessionInfo) => s.title || s.sessionId.slice(0, 8);
		/** Marks the group; every page's list hears of it. */
		const mark = async (group: SessionInfo[], at: string | undefined) => {
			await Promise.all(
				group.map((s) =>
					this.#r.sessions.setArchived(s.sessionId, at, s !== self),
				),
			);
			for (const s of group)
				void this.#r.broadcast("session.state", { sessionId: s.sessionId });
		};
		if (restore) {
			// Back with it: only the workers archived with it, not those archived alone.
			const at = await this.#r.sessions.archivedAtOf(sessionId);
			const ats = await Promise.all(
				workers.map((w) => this.#r.sessions.archivedAtOf(w.sessionId)),
			);
			const along = workers.filter((_, i) => at && ats[i] === at);
			await mark([...along, self], undefined);
			return { items: [] };
		}
		// Workers archived before stay as they are.
		const group = [...workers.filter((w) => !w.archived), self];
		// Every check before the first close: a refusal changes nothing.
		for (const s of group)
			if (await this.#r.sessions.hasClaude(s.sessionId))
				throw new Error(`"${name(s)}" is still running; it cannot be archived`);
		const items: SessionArchived["items"] = [];
		for (const s of group) {
			// A ticket session's worktree is what its ticket comes back to.
			const ticket = await this.#r.sessions.ticketOf(s.sessionId);
			const kept = ticket !== undefined && s.worktree && !s.worktree.removed;
			items.push({
				...(kept
					? {
							sessionId: s.sessionId,
							worktree: {
								removed: false,
								reason: `a session of ticket ${ticketRef(ticket)}: its worktree stays for the ticket's come-back`,
							},
						}
					: await this.close(s.sessionId)),
				title: s.title,
			});
		}
		await mark(group, new Date().toISOString());
		this.#r.log(`archived ${group.map((s) => s.sessionId).join(" ")}`);
		return { items };
	}

	/** FOX-173: ends a waiting session's idle claude; the wake-up's send resumes it. */
	async closeIdle(sessionId: string) {
		await this.#r.sessions
			.closeIdle(sessionId)
			.catch((e) =>
				this.#r.log(`close idle ${sessionId}: ${(e as Error).message}`),
			);
	}

	/**
	 * Interrupts planner `id`'s turn (or waiting question) and closes it,
	 * trying once a second while it starts or its turn winds down, then every
	 * 30s (a claude left from before a restart cannot be interrupted: its
	 * turn has to end). Kept on disk until done, so a restart goes on; ends
	 * early only if the session is gone.
	 */
	async interruptAndClose(id: string) {
		// One loop per session (a restart's replay and a new command).
		if (this.#closing.has(id)) return;
		this.#closing.add(id);
		try {
			await this.#closeUntilDone(id);
		} finally {
			this.#closing.delete(id);
		}
	}

	async #closeUntilDone(id: string) {
		await this.closeLater.add(id).catch(this.#saveFailed);
		const slowFrom = Date.now() + 2 * 60_000;
		for (;;) {
			const st = this.#r.sessions.state(id);
			if (st === "busy" || st === "waiting")
				await this.#r.quotaWatch.ownerInterrupt(id).catch(() => {});
			try {
				await this.close(id);
				break;
			} catch (e) {
				// No meta any more: the session is gone.
				if (!(await this.#r.sessions.isPlanner(id))) {
					this.#r.log(`interrupt and close ${id}: ${(e as Error).message}`);
					break;
				}
				const ms = Date.now() > slowFrom ? 30_000 : 1000;
				await new Promise((r) => setTimeout(r, ms));
			}
		}
		await this.closeLater.delete(id).catch(this.#saveFailed);
	}
}
