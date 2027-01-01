import {
	type AnswerPictures,
	CONFLICT_AUTH_TYPE,
	checkAuthorization,
	checkConflictAuthorization,
	dependsOf,
	type ImageAttachment,
	imagesHash,
	isAuthorization,
	kindOf,
	repoOfLegacyPath,
	type StartGrant,
	specHash,
	type Ticket,
	type TicketEvent,
	ticketRef,
} from "@fox/shared";
import { worktreeDirty } from "../accept.ts";
import type { Agent } from "../agents.ts";
import type { Runner } from "../runner.ts";
import { commitOf, missingBase, syncBase } from "../sync.ts";
import { notHere, takeoverStart } from "../takeover.ts";
import {
	comeBackBrief,
	conflictComeBack,
	hasOwnerNote,
	newAnswers,
	runnerReturned,
	ticketBrief,
} from "../ticket-run.ts";
import {
	HubAway,
	NO_AGENT,
	RESTARTING,
	WaitingOnPrerequisites,
	WHY,
	waitingOn,
} from "./common.ts";

const ANOTHER_STARTING = "another ticket is starting; try again";

/** The blocker a ticket gets when Claude's safeguards refused its session for good. */
const SAFEGUARD_WHERE = "Claude safeguards";

const SAFEGUARD_NEED =
	"Claude's safeguards stopped this session, and a flagged session is refused again on every later message, so it cannot go on. Approve the ticket again: the runner then starts a new session from this session's last commit.";

/** How long op start / start.release are tried again while the hub is away. */
const TELL_HUB_MS = 2 * 60_000;

/** Starting a ticket's session: the scheduler's starts, manual ones and come-backs, and refusing one. */
export class TicketStarts {
	readonly #r: Runner;

	constructor(r: Runner) {
		this.#r = r;
	}

	/** A ticket start is between fetching the ticket and spawning claude. */
	starting = false;

	/** The hub's scheduler says "now". Everything else is checked here. */
	async autoStart(ticket: number, resume = false, agent?: string) {
		// The hub may ask for the next one while this runner still makes a
		// session (#54: several run at once): that one goes when this ends.
		if (this.#r.stopped) return;
		if (this.starting) {
			this.#autoAgain = { ticket, resume, agent };
			return this.#r.log(
				`ticket ${ticketRef(ticket)}: after the start in progress`,
			);
		}
		if (!this.#r.autoStart)
			return this.#r.log(
				`auto-start is paused; not starting ticket ${ticketRef(ticket)}`,
			);
		if (agent && !this.#r.agents.get(agent))
			return this.#r.log(
				`no agent ${agent} here; not starting ticket ${ticketRef(ticket)}`,
			);
		if (!this.#r.quotaWatch.quotaOk(resume, agent))
			return this.#r.log(`quota low; not starting ticket ${ticketRef(ticket)}`);
		try {
			const { sessionId, cwd } = await this.startTicket(ticket, { agent });
			this.#r.log(
				`auto-started ticket ${ticketRef(ticket)}: session ${sessionId}`,
			);
			await this.#r.broadcast("session.created", { sessionId, cwd });
			// The owner pressed Prepare to shut down while this one started.
			await this.#r.shutdown.askToStop([sessionId]);
		} catch (e) {
			this.#r.log(
				`auto-start ticket ${ticketRef(ticket)}: ${(e as Error).message}`,
			);
		}
	}

	/**
	 * The one way a ticket starts, by the scheduler or by a signed 開工:
	 * fetch it and its stored authorization from the hub, require a paired
	 * device's signature over this exact spec and these overrule notes, and
	 * spend the authorization id (on disk) before claude spawns. A bad grant
	 * blocks the ticket until the owner approves (signs) it again.
	 */
	async startTicket(
		id: number,
		o: {
			prompt?: string;
			/** Only with the conflict grant this runner's 驗收 holds (#35). */
			held?: boolean;
			/** The agent the scheduler or the owner's page picked; see #ticketAgent. */
			agent?: string;
		},
	): Promise<{ sessionId: string; cwd: string }> {
		const startText = hasOwnerNote(o.prompt) ? o.prompt : undefined;
		const refuse = (why: string) => this.refuse(id, why, startText);
		if (this.#r.stopped) throw new Error("the runner is stopping");
		if (this.#r.restarting) throw new Error(RESTARTING);
		if (this.starting) throw new Error(ANOTHER_STARTING);
		this.starting = true;
		this.#r.shutdown.busyChanged();
		let done = () => {};
		this.startIdle = new Promise((r) => {
			done = r;
		});
		/** The hub let it through (start.check) / heard op start. */
		let checked = false;
		let started = false;
		try {
			const {
				ticket: t,
				events,
				dependencies: deps = [],
				refs,
			} = await this.#r.show(id, true);
			if (t.status !== "ready")
				throw new Error(
					`ticket ${ticketRef(id)} is ${t.status}; approve it first`,
				);
			// Prerequisites not done: not now, but nothing is spent or blocked;
			// it starts once they are (or the owner drops them).
			const waiting = waitingOn(t, deps);
			if (waiting) throw new WaitingOnPrerequisites(`${waiting}; not starting`);
			// Another runner's ticket (FOX-65: ranOn, or a reassign grant naming
			// another one): not here, nothing spent, nothing blocked.
			const elsewhere = notHere(t, this.#r.id);
			if (elsewhere) {
				await this.#r
					.ticketCall(id, "runner", "start.refused", {
						reason: elsewhere,
					})
					.catch((e: Error) =>
						this.#r.log(`ticket ${ticketRef(id)} start.refused: ${e.message}`),
					);
				throw new Error(elsewhere);
			}
			// A conflict grant starts the ticket only while the 驗收 it was
			// signed with holds it (it spent the id when it began).
			const grant = t.authorization;
			const conflict = grant?.type === CONFLICT_AUTH_TYPE;
			const back = this.#r.accepts.accepting.get(id)?.back;
			const held = conflict && back?.grant.id === grant.id ? back : undefined;
			// Once: a signed 開工 may reach it after the return already started.
			if (o.held && !held)
				throw new Error(
					`ticket ${ticketRef(id)} no longer holds this Accept's conflict grant`,
				);
			if (held?.started)
				throw new Error(
					`ticket ${ticketRef(id)} was already sent back to its session`,
				);
			// While its 驗收 sends it back, a 開工 with the owner's own note
			// would get the small-fix brief: let the return go first.
			if (held && hasOwnerNote(o.prompt))
				throw new Error(
					`ticket ${ticketRef(id)} is being sent back to its session on an Accept conflict; send your note to that session once it runs`,
				);
			const checkOn = (x: Ticket) =>
				conflict
					? checkConflictAuthorization(grant, x, this.#r.keyOf)
					: checkAuthorization(grant, x, this.#r.keyOf);
			let check = await checkOn(t);
			// Signed before the hub stored repo names (FOX-59): over the old
			// path, if this runner's own list maps it to the same name.
			if (
				!check.ok &&
				check.reason === "spec" &&
				t.legacyRepo &&
				repoOfLegacyPath(t.legacyRepo, this.#r.repos.list)?.name === t.repo
			)
				check = await checkOn({ ...t, repo: t.legacyRepo });
			const answers = await this.#answerPictures(t);
			// Not the pictures the owner signed: as if the spec had changed.
			if (check.ok && !answers)
				check = { ok: false, reason: "spec", signed: true };
			if (conflict && !held) {
				// Burnt only when the device really signed it (as below).
				if (check.ok || check.signed)
					await this.#r.used.use(grant.id, id, "refused: conflict");
				await refuse(
					"A conflict grant works only within its own Accept (that Accept is over, or this is not it): the owner must approve again (sign again)",
				);
				throw new Error("the conflict grant is outside its Accept");
			}
			if (!check.ok) {
				// A good signature over the wrong content: never good again.
				if (check.signed && t.authorization)
					await this.#r.used.use(
						t.authorization.id,
						id,
						`refused: ${check.reason}`,
					);
				await refuse(
					`Spec and signature do not match (${WHY[check.reason]}): the owner must approve again (sign again)`,
				);
				throw new Error(`spec and signature do not match (${check.reason})`);
			}
			const auth = t.authorization as NonNullable<Ticket["authorization"]>;
			// Before the authorization is spent: a runner that cannot take
			// this one now leaves it ready for later (or another) untouched.
			const cwd = await this.#r.repos.ticketRepo(t);
			const agent = this.#ticketAgent(t, o.agent);
			// The hub's word before anything is spent (#54): this runner full
			// or out of quota → the ticket stays ready, the grant unused. Let
			// through, the ticket holds a place at the hub until op start.
			await this.#r
				.ticketCall(id, "runner", "start.check", {
					agent: agent.id,
				})
				.catch((e) => {
					// No answer: the hub may have let it through all the same.
					if (e instanceof HubAway) checked = true;
					throw e;
				});
			checked = true;
			// Back to ready (blocker answered, overruled, 退回重做): the same
			// session goes on in its worktree, with what it already knows.
			// A conflict return goes to the session its 驗收 checked.
			// Sessions from before an owner's reassign are never gone back to
			// (FOX-65); with none of its own since, this runner takes it over.
			const last = () =>
				this.#r.sessions.ticketSession(id, t.handover?.sessions);
			let again = held?.session ?? (await last());
			// Cut off in its worktree setup (FOX-389): claude never ran there, so
			// it goes, and the one before it (if any) counts.
			while (!held && again && (await this.#r.sessions.setupCutOff(again))) {
				await this.#r.sessions.discard(again);
				again = await last();
			}
			// Claude's safeguards refused that session for good: every
			// message to it would be refused again, so a new session goes on
			// from its branch (its worktree left as it is).
			const refused =
				!held && again && (await this.#r.sessions.refused(again))
					? await this.#refusedStart(again, refuse)
					: undefined;
			if (refused) again = undefined;
			const takeover =
				!again && !refused && t.handover ? t.handover : undefined;
			// A held conflict grant was spent when its 驗收 began.
			if (held) held.started = true;
			else if (!(await this.#r.used.use(auth.id, id, "start"))) {
				await refuse(
					"Grant used: this start authorization was already used; the owner must approve again (sign again)",
				);
				throw new Error("grant already used");
			}
			// Spent like any start that then fails (開工失敗): the hub drops the
			// grant on refuse, so the owner re-approves after fixing the repo.
			const clone = await this.#r.repos.cloneProblem(t.repo);
			if (clone) {
				await refuse(clone);
				throw new Error(clone);
			}
			const sync = await syncBase(cwd);
			if (!sync.ok) {
				await refuse(sync.reason);
				throw new Error(sync.reason);
			}
			this.#r.log(`ticket ${ticketRef(id)}: ${sync.note}`);
			const start =
				refused?.start ?? (takeover && (await takeoverStart(cwd, takeover)));
			const conflictBase =
				held?.base ??
				(again && (await this.#conflictFix(again, t, events, auth, o.prompt)));
			// Without the answers' pictures: an answer does not change the spec.
			const spec = await specHash({ ...t, answerImages: undefined });
			// Every image of the ticket: its own, then the owner's answers' (FOX-218).
			const pictures = [
				...(t.images ?? []),
				...(answers ?? []).flatMap((a) => a.images),
			];
			let sessionId: string;
			try {
				if (again) {
					await this.#r.sessions.setAuthorization(
						again,
						auth.id,
						t.weight,
						kindOf(t),
						t.repo,
					);
					if (kindOf(t) === "art")
						await this.#r.sessions.saveReferences(again, pictures);
					const need = await this.#r.sessions.specNeeded(again, spec);
					const brief = comeBackBrief(t, auth, o.prompt ?? "", events, {
						spec: need?.why,
						// Said only when it is the small fix the runner's return was for.
						conflictReturn:
							Boolean(conflictBase) &&
							(Boolean(held) || runnerReturned(events)),
						conflict: conflictBase,
						answers,
					});
					await this.#r.sessions.send(again, brief, undefined, [
						...(need ? (t.images ?? []) : []),
						// It has the earlier ones.
						...newAnswers(events, answers ?? []).flatMap((a) => a.images),
					]);
					// Only once sent: a start that failed sends it again.
					if (need)
						await this.#r.sessions.specSent(again, { hash: spec, at: need.at });
					sessionId = again;
				} else {
					const first = ticketBrief(t, auth, o.prompt ?? "", events, {
						dependencies: deps.filter((d) => dependsOf(t).includes(d.id)),
						refs,
						...(takeover && { takeover: { ...takeover, start } }),
						...(refused && { refused }),
						answers,
					});
					sessionId = await this.#r.sessions.create(cwd, first, {
						title: `${ticketRef(id)}: ${t.title}`,
						worktree: start ? { start } : {},
						ticket: id,
						weight: t.weight,
						kind: kindOf(t),
						repo: t.repo,
						authorization: auth.id,
						startText,
						spec,
						agent: agent.id,
						// FOX-97: the signed images, in a new session's first message.
						...(pictures.length && { images: pictures }),
					});
				}
			} catch (e) {
				await refuse(`Start failed: ${(e as Error).message}`);
				throw e;
			}
			// The session runs: its place stays held at the hub whatever comes
			// (no start.release); op start is tried until the hub has it.
			started = true;
			const ran = this.#r.sessions.agentOf(sessionId) ?? agent.id;
			if (
				(await this.#tellHub(id, sessionId, "start", { agent: ran })) ===
				"refused"
			)
				void this.#r.closings.dropIfMoved(id);
			this.#r.log(
				`ticket ${ticketRef(id)}: session ${sessionId} (authorization ${auth.id} from ${check.kid})`,
			);
			return { sessionId, cwd };
		} finally {
			// Let through (maybe) but never started: give the place back.
			if (checked && !started)
				void this.#tellHub(id, "runner", "start.release");
			this.starting = false;
			this.#r.shutdown.busyChanged();
			done();
			const next = this.#autoAgain;
			this.#autoAgain = undefined;
			if (next !== undefined)
				setTimeout(
					() => void this.autoStart(next.ticket, next.resume, next.agent),
					0,
				);
		}
	}

	/**
	 * A runner op the hub must hear (op start for a session already made,
	 * start.release): tried again while the hub is away or does not answer,
	 * for up to TELL_HUB_MS; anything else is only logged.
	 */
	async #tellHub(
		id: number,
		session: string,
		op: string,
		body: Record<string, unknown> = {},
	): Promise<"ok" | "refused" | "away"> {
		const end = Date.now() + TELL_HUB_MS;
		for (;;) {
			try {
				await this.#r.ticketCall(id, session, op, body);
				return "ok";
			} catch (e) {
				if (!(e instanceof HubAway) || this.#r.stopped || Date.now() > end) {
					this.#r.log(`ticket ${ticketRef(id)} ${op}: ${(e as Error).message}`);
					return e instanceof HubAway ? "away" : "refused";
				}
				await new Promise((r) => setTimeout(r, 2000));
			}
		}
	}

	/** A scheduler start that came while another start ran (see autoStart()). */
	#autoAgain?: { ticket: number; resume: boolean; agent?: string };

	/**
	 * The agent a ticket runs with (FOX-177): the one it ran with here
	 * (ranOn this runner and `agent`), else the scheduler's pick, else the
	 * first agent whose login works. One that is gone or not logged in →
	 * the ticket stays ready (nothing spent), like a failed self-check.
	 */
	#ticketAgent(t: Ticket, picked?: string): Agent {
		const bound = t.ranOn === this.#r.id ? t.agent : undefined;
		const want = bound ?? picked;
		const a = want
			? this.#r.agents.list.find((x) => x.id === want)
			: this.#r.agents.list.find((x) => !x.problem);
		const why = !a
			? want
				? `no agent ${want} on this runner`
				: (this.#r.agents.list[0]?.problem ?? NO_AGENT)
			: a.problem;
		if (why) {
			this.#r.log(
				`ticket ${ticketRef(t.id)} not started here (stays ready): ${why}`,
			);
			throw new Error(`Incomplete setup: ${why}`);
		}
		return a as Agent;
	}
	/**
	 * Settles when no start is in progress. Runner.stop() waits for it (bounded),
	 * so a stop mid-start does not leave a claude spawned after closeAll.
	 */
	startIdle: Promise<void> = Promise.resolve();

	/**
	 * A come-back that is only a conflict fix: the base to merge. The hub's
	 * log must say so (conflictComeBack), and the session's own branch must
	 * still be the handed-in commit and lack the current base.
	 */
	async #conflictFix(
		session: string,
		t: Ticket,
		events: TicketEvent[],
		auth: StartGrant,
		prompt?: string,
	): Promise<string | undefined> {
		if (!conflictComeBack(events, auth, prompt)) return;
		// Runs after the grant is spent: any failure means the whole flow.
		return this.baseToMerge(session, t);
	}

	/**
	 * The base `session`'s branch lacks while it is still the commit `t`
	 * handed in (missingBase); undefined otherwise or on any error.
	 */
	async baseToMerge(session: string, t: Ticket) {
		if (!t.delivery) return undefined;
		try {
			const w = await this.#r.sessions.worktreeOf(session);
			return (
				w && (await missingBase(w.repo, w.branch, t.delivery.head, w.base))
			);
		} catch {
			return undefined;
		}
	}

	/**
	 * startTicket, again while another start holds `starting` (a slow fetch
	 * may take minutes): a conflict return waits it out (≤10 min) rather
	 * than give up.
	 */
	async startPatiently(id: number) {
		const end = Date.now() + 10 * 60_000;
		for (;;) {
			try {
				return await this.startTicket(id, { held: true });
			} catch (e) {
				if ((e as Error).message !== ANOTHER_STARTING || Date.now() > end)
					throw e;
				await new Promise((r) => setTimeout(r, 500));
			}
		}
	}

	/**
	 * Why this runner does not take the owner's reassign grant (FOX-65), or
	 * undefined: signed by a device paired here, for this ticket as the
	 * hub has it, naming this runner, and not spent. Spends nothing.
	 */
	async grantProblem(t: Ticket, grant: unknown): Promise<string | undefined> {
		if (!isAuthorization(grant)) return WHY.malformed;
		if (!this.#r.id || grant.body.runner !== this.#r.id)
			return "the grant does not reassign it to this runner";
		const check = await checkAuthorization(grant, t, this.#r.keyOf);
		if (!check.ok) return WHY[check.reason];
		if (this.#r.used.has(grant.id)) return "grant already used";
		return undefined;
	}

	/**
	 * The images of the owner's answers (FOX-218), each answer's in a frame of
	 * its own; undefined when they are not the ones the ticket's hashes name.
	 */
	async #answerPictures(t: Ticket): Promise<AnswerPictures[] | undefined> {
		const answers = await Promise.all(
			(t.answerImages ?? []).map(async ({ at, where, hash }) => {
				const { images } = (await this.#r.ticketCall(t.id, "runner", "images", {
					at,
				})) as { images: ImageAttachment[] };
				return { at, where, images, ok: (await imagesHash(images)) === hash };
			}),
		);
		return answers.every((a) => a.ok) ? answers : undefined;
	}

	/**
	 * Where a new session of ticket `id` starts when its session `sid` was
	 * refused by Claude's safeguards: that session's branch head. A worktree
	 * with uncommitted changes is not left behind: the start is refused
	 * (before the grant is spent) until the owner commits or drops them.
	 */
	async #refusedStart(sid: string, refuse: (why: string) => Promise<void>) {
		const wt = await this.#r.sessions.worktreeOf(sid);
		if (!wt) throw new Error(`session ${sid} has no worktree`);
		const dirty = await worktreeDirty(wt.path);
		if (dirty) {
			const why = `Claude's safeguards refused session ${sid}, so a new session must take over, but its worktree ${wt.path} has uncommitted changes: commit or discard them there by hand, then approve again`;
			await refuse(why);
			throw new Error(why);
		}
		const start = await commitOf(wt.path, "HEAD");
		if (!start) throw new Error(`no HEAD commit in ${wt.path}`);
		return { session: sid, branch: wt.branch, start };
	}

	/**
	 * Claude's safeguards refused a turn of ticket session `sessionId` for
	 * good: it cannot go on, so its running ticket gets a blocker (else it
	 * would stay running with nobody working on it). Approved again, the
	 * start makes a new session (#refusedStart).
	 */
	async onRefused(sessionId: string) {
		const m = await this.#r.sessions.authorizedTicketSession(sessionId);
		if (!m) return;
		// A come-back's op start reaches the hub first (startTicket ends after it).
		await this.startIdle;
		try {
			const { ticket: t } = await this.#r.show(m.ticket);
			// Only the ticket's current session: a message to an older refused one
			// (refused again) must not block the session working on it now.
			if (
				t.status !== "running" ||
				(await this.#r.sessions.ticketSession(m.ticket)) !== sessionId
			)
				return;
			await this.#r.ticketCall(m.ticket, sessionId, "blocker", {
				where: SAFEGUARD_WHERE,
				need: SAFEGUARD_NEED,
			});
			this.#r.log(
				`ticket ${ticketRef(m.ticket)}: session ${sessionId} refused by Claude's safeguards; blocked`,
			);
		} catch (e) {
			this.#r.log(
				`ticket ${ticketRef(m.ticket)}: blocker for refused session ${sessionId}: ${(e as Error).message}`,
			);
		}
	}

	async refuse(id: number, reason: string, text?: string) {
		this.#r.log(`ticket ${ticketRef(id)} refused: ${reason}`);
		await this.#r
			.ticketCall(id, "runner", "refuse", { reason, text })
			.catch((e) =>
				this.#r.log(`ticket ${ticketRef(id)} refuse: ${(e as Error).message}`),
			);
	}
}
