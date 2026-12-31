import {
	type ConflictAuthorization,
	checkConflictAuthorization,
	type DependencyInfo,
	manualPending,
	type Squash,
	squashTitle,
	type Ticket,
	ticketRef,
} from "@fox/shared";
import {
	type AcceptResult,
	checkMerge,
	conflictBackText,
	dropSquash,
	git,
	mergedText,
	mergeTicket,
	oneAtATime,
	type PublishResult,
	pathsOnBase,
	publishBase,
	restoreSquash,
	runDeploy,
} from "../accept.ts";
import { checkMerged, hasAcceptCheck } from "../accept-check.ts";
import type { Runner } from "../runner.ts";
import { SYNC_REMOTE, syncBase } from "../sync.ts";
import {
	HUB_WAIT_MS,
	WaitingOnPrerequisites,
	WHY,
	waitingOn,
} from "./common.ts";

/** 驗收 (the accept queue: squash, push, deploy) and the merge checks of handed-in tickets. */
export class Accepts {
	readonly #r: Runner;

	constructor(r: Runner) {
		this.#r = r;
	}

	/** One process may run several runners (tests): each its own queues. */
	get #key() {
		return `accept:${this.#r.o.paths.stateDir}`;
	}

	/** `f` in `repo`'s accept queue here: nothing else squashes or deploys in its checkout meanwhile. */
	inTurn<T>(repo: string, f: () => Promise<T>): Promise<T> {
		return oneAtATime(`${this.#key}:${repo}`, f);
	}

	/**
	 * 驗收 pressed and not over, by ticket, in the order pressed
	 * (queueAccept). `repo`: whose queue it is in, once read (FOX-214).
	 * `back`: the conflict grant this 驗收 is
	 * sending the ticket back with (set only once it conflicted and the hub
	 * was told), with the session and the base for #33's brief.
	 */
	accepting = new Map<
		number,
		{
			repo?: string;
			back?: {
				grant: ConflictAuthorization;
				session: string;
				base: string;
				started?: boolean;
			};
		}
	>();

	/**
	 * Puts a pressed 驗收 in its repo's queue (FOX-214): one at a time per
	 * repo, in the order pressed, until its result is at the hub; other
	 * repos' do not wait for it. The repo is the hub's to say, so those
	 * reads go one at a time too: a later press never overtakes. Never
	 * throws.
	 */
	async queueAccept(ticket: number, conflictAuth?: ConflictAuthorization) {
		const entry: { repo?: string } = {};
		this.accepting.set(ticket, entry);
		// The page keeps 驗收 busy while the status lists it (FOX-96):
		// sent before the ack, so the button never shows idle between.
		this.#r.sendStatus();
		const status = () => {
			if (!this.#r.stopped) this.#r.sendStatus();
		};
		const until = Date.now() + HUB_WAIT_MS;
		try {
			const { turn } = await oneAtATime(this.#key, async () => {
				const { repo, delivery } = (
					await this.#r.whenHub(() => this.#r.show(ticket), until)
				).ticket;
				entry.repo = repo;
				status();
				// Wrapped: the reads of later presses do not wait for the turn.
				return {
					turn: this.inTurn(repo, async () => {
						// Nothing begins on a runner that is going away.
						if (this.#r.stopped) return;
						// The page signs the head it showed; without a grant, what the
						// hub had at the press.
						await this.#accept(
							ticket,
							conflictAuth?.body.head ?? delivery?.head,
							conflictAuth,
						);
					}),
				};
			});
			await turn;
		} catch (e) {
			await this.#sayAccept(ticket, "failed", (e as Error).message);
		} finally {
			this.accepting.delete(ticket);
			status();
		}
	}

	/**
	 * Writes a step or the outcome of a 驗收 on the ticket, with its `commit`
	 * once that is on the base; never throws.
	 */
	#sayAccept(
		id: number,
		result: "note" | "done" | "failed",
		text: string,
		commit?: string,
	) {
		return this.#r
			.ticketCallPatient(id, "accept", {
				result,
				text,
				...(commit && { commit }),
			})
			.catch((e) =>
				this.#r.log(
					`ticket ${ticketRef(id)} accept ${result}: ${(e as Error).message}`,
				),
			);
	}

	/**
	 * 驗收 (signed by the owner): merge the handed-in commit into the repo's
	 * base on this runner (the one it ran on, FOX-68), run the repo's deploy
	 * script (FOX-128: from its signed settings at the hub),
	 * mark the ticket done. Every step and the outcome are written on the
	 * ticket; a deploy may restart the hub, so reads and reports wait for the
	 * connection to come back (whenHub). `pressed`: the head handed in when
	 * the owner pressed; one handed in while this waited is not accepted.
	 */
	async #accept(
		id: number,
		pressed: string | undefined,
		conflictAuth?: ConflictAuthorization,
	) {
		const say = (result: "note" | "done" | "failed", text: string) =>
			this.#sayAccept(id, result, text, commit);
		let commit: string | undefined;
		// The repo, once its base holds the ticket: the other hand-ins are
		// checked against it after the deploy (#34), in the background, so
		// they never hold the 驗收 (or a restart it asked for) up.
		let mergedIn: string | undefined;
		try {
			// Spent at once: whatever happens, this grant serves this 驗收 only.
			const unused =
				conflictAuth && (await this.#r.used.use(conflictAuth.id, id, "accept"));
			const { ticket: t, dependencies: deps = [] } = await this.#r.whenHub(() =>
				this.#r.show(id, Boolean(conflictAuth)),
			);
			if (t.status !== "review")
				return void (await say(
					"failed",
					`The ticket is ${t.status}, not in review`,
				));
			const d = t.delivery;
			if (!d)
				return void (await say(
					"failed",
					"No handed-in branch (an old ticket): merge it by hand, then press Mark done",
				));
			if (d.head !== pressed)
				return void (await say(
					"failed",
					"The ticket was handed in again while this Accept waited: review it and press Accept again",
				));
			// The page turns 驗收 off for these too; a stale page must not
			// get past it (FOX-75: no skipping, the owner ticks or deletes them).
			const before = manualPending(t, "before").length;
			if (before)
				return void (await say(
					"failed",
					`${before} manual step(s) before accept not done yet: tick (or delete) them, then press Accept`,
				));
			// The runner it ran on finishes it: its session and clone are
			// there. One that ran nowhere is the runner the page sent it to.
			if (t.ranOn && t.ranOn !== this.#r.id)
				return void (await say(
					"failed",
					`The ticket ran on another runner (${t.ranOn}), which runs its Accept: reload the page and press it again`,
				));
			const dir = this.#r.repos.dir(t.repo);
			const { m, pub } = await this.#squashAndPublish(t, d);
			if (!m.ok) {
				if (m.conflict && conflictAuth) {
					const why = unused
						? await this.#sendBack(id, t, deps, conflictAuth, m.conflict)
						: "the conflict grant was already used";
					if (!why) return;
					return void (await say(
						"failed",
						`${m.reason} (not sent back by itself: ${why})`,
					));
				}
				return void (await say("failed", m.reason));
			}
			mergedIn = t.repo;
			const merged = mergedText(d.branch, m);
			this.#r.log(`ticket ${ticketRef(id)}: ${merged}`);
			if (!pub.ok)
				return void (await say(
					"failed",
					`${merged}, but ${pub.reason}. Once fixed, pressing Accept again pushes and then deploys`,
				));
			commit = m.merged;
			if (pub.note) this.#r.log(`ticket ${ticketRef(id)}: ${pub.note}`);
			const pushed = `${merged}${pub.pushed ? `, pushed to ${SYNC_REMOTE}` : ""}${pub.note ? ` (${pub.note})` : ""}`;
			// FOX-128: the deploy script is the hub's, signed by the owner. A
			// repo off the hub's list (an old ticket's absolute path) has none.
			const set = await this.#r.deploys.settings(t.repo, true);
			if (!set.ok && set.reason === "missing") {
				await say(
					"done",
					`${pushed}; the repo is not on the hub's repo list, nothing deployed`,
				);
				return void (await this.#closeTicketSessions(id));
			}
			if (!set.ok && set.reason !== "unsigned")
				return void (await say(
					"failed",
					`${pushed}, but ${set.error}, so nothing was deployed. Once fixed, pressing Accept again only reruns the deploy`,
				));
			if (!set.ok || !set.settings.deploy) {
				await say(
					"done",
					`${pushed}; ${set.ok ? "the repo has no deploy script" : "the repo settings are not signed"}, nothing deployed`,
				);
				return void (await this.#closeTicketSessions(id));
			}
			const on = set.settings.deployOn;
			if (on && on.pub !== this.#r.pub) {
				const dep = await this.#r.deploys.ask(
					{
						to: on.id,
						ticket: id,
						// Not known for an old squash: the base just pushed has it.
						commit: commit ?? (await git(dir, ["rev-parse", "HEAD"])),
					},
					() => say("note", `${pushed}, deploying on runner (${on.id})`),
				);
				if (!dep.ok)
					return void (await say("failed", `${pushed}, but ${dep.text}`));
				await say("done", `${pushed}, deployed on runner (${on.id})`);
				return void (await this.#closeTicketSessions(id));
			}
			await say("note", `${pushed}, deploying`);
			const dep = await runDeploy(
				dir,
				set.settings.deploy,
				id,
				this.#r.o.paths.stateDir,
			);
			this.#r.log(
				`ticket ${ticketRef(id)}: deploy exit ${dep.code} (${dep.log})`,
			);
			if (!dep.ok)
				return void (await say(
					"failed",
					`${merged}, but the deploy failed (exit ${dep.code}, log ${dep.log}). Once fixed, pressing Accept again only reruns the deploy:\n${dep.tail}`,
				));
			await say("done", `${merged}, deployed`);
			await this.#closeTicketSessions(id);
		} catch (e) {
			await say("failed", (e as Error).message);
		} finally {
			// The base may have moved on (a merge, or by hand before an
			// already-merged 驗收): what would the other hand-ins get now?
			if (mergedIn) {
				void this.#checkReviews(mergedIn, id);
				void this.#checkArtifacts(mergedIn);
			}
		}
	}

	/**
	 * 驗收's squash and push (FOX-68): bring the local base up to fox-sync's
	 * (a clone only moves at ticket starts otherwise), squash the hand-in
	 * onto it, push it. If fox-sync refuses the push because its base moved
	 * on meanwhile (another runner's 驗收), drop the squash, fast-forward to
	 * fox-sync again and do it once more: a conflict then is the merge's
	 * result as any other. A push that still fails takes this ticket's
	 * squash back off the local base (dropSquash), so the base is never left
	 * with an unpushed commit that the other runner's 驗收 would make it
	 * diverge from (every later start's sync would refuse); pressing 驗收
	 * again squashes and pushes anew. Never forced. A failed merge comes
	 * back as `m`, a failed push after the squash was taken off as `m` too
	 * (nothing merged), else as `pub`.
	 *
	 * A squash whose repo has `.fox/accept-check` is checked before the
	 * push (FOX-214, checkMerged), the one made again after a refused push
	 * too. The check takes minutes, so the squash is off the local base
	 * meanwhile: a ticket starting then must not branch from it, and a
	 * runner killed then leaves nothing behind. A failed one stays off
	 * (thrown: nothing merged).
	 */
	async #squashAndPublish(
		{ id, repo, kind }: Pick<Ticket, "id" | "repo" | "kind">,
		d: NonNullable<Ticket["delivery"]>,
	): Promise<{ m: AcceptResult; pub: PublishResult }> {
		const dir = this.#r.repos.dir(repo);
		const sync = async () => {
			const s = await syncBase(dir);
			if (!s.ok) this.#r.log(`ticket ${ticketRef(id)}: ${s.reason}`);
			return s.ok;
		};
		await sync();
		for (let again = false; ; again = true) {
			// Read after the sync: whatever it brought in was recorded before.
			const squashes = await this.#r.whenHub(() => this.squashes(repo));
			const m = await mergeTicket({
				...(d.subject && { title: squashTitle({ kind }, d.subject) }),
				repo: dir,
				branch: d.branch,
				head: d.head,
				squashes,
				record: (commit) =>
					this.#r.ticketCallPatient(id, "squash", { commit, head: d.head }),
			});
			if (!m.ok) return { m, pub: { ok: true, pushed: false } };
			let moved = false;
			if (!m.already && (await hasAcceptCheck(dir, m.merged))) {
				if (!(await dropSquash(dir, m.merged)))
					throw new Error(
						`${m.base} moved on right after the squash ${m.merged.slice(0, 8)}: press Accept again`,
					);
				const problem = await checkMerged(this.#r.sandbox, dir, m.merged, {
					name: repo,
					stateDir: this.#r.o.paths.stateDir,
				});
				if (problem)
					throw new Error(
						`the check before the push to ${m.base} failed, so nothing was merged or deployed: ${problem}`,
					);
				// Minutes have passed: sent back, cancelled or handed in again?
				const { ticket: now } = await this.#r.whenHub(() => this.#r.show(id));
				if (now.status !== "review" || now.delivery?.head !== d.head)
					throw new Error(
						`the ticket left review or was handed in again during the check (now ${now.status}): nothing was merged`,
					);
				// It could push, but no longer deploy or report.
				if (this.#r.stopped)
					throw new Error("the runner stopped during the check");
				moved = !(await restoreSquash(dir, m.base, m.merged));
			}
			const pub: PublishResult = moved
				? {
						ok: false,
						rejected: true,
						reason: `the local ${m.base} moved on during the check`,
					}
				: await publishBase(dir, m.base, d.branch);
			if (pub.ok) return { m, pub };
			const raced = pub.rejected === true;
			if (raced && !again)
				this.#r.log(
					`ticket ${ticketRef(id)}: ${m.base} moved on (${pub.reason}); squashing again on top of it`,
				);
			// A hand-in merged as it is (no squash) is not this 驗收's to undo.
			const dropped =
				moved ||
				(m.merged !== undefined &&
					m.merged !== d.head &&
					(await dropSquash(dir, m.merged)));
			if (raced && !again && dropped && (await sync())) continue;
			const reason = `${pub.reason}${raced && again ? ` (${m.base} moved on again after the second squash)` : ""}`;
			return dropped
				? {
						m: {
							ok: false,
							reason: `${reason} (the squash was taken off the local ${m.base}; nothing merged). Once fixed, pressing Accept again squashes and pushes anew`,
						},
						pub,
					}
				: { m, pub };
		}
	}

	/** The squash commits the hub knows for `repo` (its name on the list). */
	squashes(repo: unknown): Promise<Squash[]> {
		return this.#r.ticketCall(undefined, "runner", "squashes", {
			repo,
		}) as Promise<Squash[]>;
	}

	/**
	 * Merge checks in flight; a restart waits for them. #checkReviews counts
	 * from its hub call on and its batch counts again once queued, so a
	 * batch may count twice: only zero matters.
	 */
	checking = 0;

	/**
	 * The base of `repo` moved on (a 驗收 merged ticket `except`): trial-merge
	 * every other review ticket of that repo against it (#34). Never throws.
	 */
	async #checkReviews(repo: string, except: number) {
		this.checking++;
		try {
			const list = (await this.#r.ticketCall(undefined, "runner", "reviews", {
				repo,
			})) as Pick<Ticket, "id" | "status" | "repo" | "ranOn" | "delivery">[];
			await this.checkMerges(
				repo,
				list.filter((t) => t.id !== except),
			);
		} catch (e) {
			this.#r.log(`merge checks for ${repo}: ${(e as Error).message}`);
		} finally {
			this.checking--;
		}
	}

	/**
	 * The base of `repo` moved on: tell the hub which artifacts of its done
	 * tickets are still there (FOX-323). A check that fails is only logged,
	 * and the artifacts stay as they were. Never throws.
	 */
	async #checkArtifacts(repo: string) {
		this.checking++;
		try {
			await oneAtATime(`artifacts:${repo}`, async () => {
				const paths = (await this.#r.ticketCall(
					undefined,
					"runner",
					"artifact.paths",
					{ repo },
				)) as string[];
				if (!paths.length) return;
				const found = await pathsOnBase(this.#r.repos.dir(repo), paths);
				await this.#r.ticketCall(undefined, "runner", "artifact.checked", {
					repo,
					...found,
				});
			});
		} catch (e) {
			this.#r.log(`artifact check for ${repo}: ${(e as Error).message}`);
		} finally {
			this.checking--;
		}
	}

	/**
	 * Trial-merge each review ticket's hand-in into its repo's base and tell
	 * the hub (`merge.check`), whichever runner this is (FOX-68: the one whose
	 * 驗收 moved the base, or whose hand-in it is). A check that cannot run
	 * is only logged: no result is never a warning. Never throws.
	 */
	checkMerges(
		repo: string,
		list: Pick<Ticket, "id" | "ranOn" | "delivery" | "status">[],
	): Promise<void> {
		if (!list.length) return Promise.resolve();
		const dir = this.#r.repos.dir(repo);
		const run = async () => {
			for (const t of list) {
				const d = t.delivery;
				if (!d || t.status !== "review") continue;
				const m = await checkMerge({
					repo: dir,
					branch: d.branch,
					head: d.head,
				});
				if (!m.ok) {
					this.#r.log(`ticket ${ticketRef(t.id)} merge check: ${m.reason}`);
					continue;
				}
				await this.#r
					.ticketCall(t.id, "runner", "merge.check", {
						head: d.head,
						base: m.base,
						baseHead: m.baseHead,
						files: m.files,
					})
					.catch((e) =>
						this.#r.log(
							`ticket ${ticketRef(t.id)} merge check: ${(e as Error).message}`,
						),
					);
			}
		};
		// One repo's checks one at a time (a batch per base move). Counted
		// from the start: a restart waits for queued ones too.
		this.checking++;
		return oneAtATime(`merge-check:${repo}`, run)
			.catch((e) => this.#r.log(`merge check: ${(e as Error).message}`))
			.finally(() => this.checking--);
	}

	/**
	 * A 驗收 of `t` conflicted and came with a conflict grant: check it as a
	 * start would (signed by a paired device, this spec, these notes, this
	 * hand-in), and that the ticket's own session is here with its branch
	 * still the handed-in one lacking the base; then the hub moves it back
	 * to ready with the grant, and the session gets #33's small-fix brief at
	 * once (auto-start paused or not: the owner's press is the signature).
	 * Returns why not, or undefined once sent back.
	 */
	async #sendBack(
		id: number,
		t: Ticket,
		deps: DependencyInfo[],
		grant: ConflictAuthorization,
		conflict: { base: string; files: string[] },
	): Promise<string | undefined> {
		const waiting = waitingOn(t, deps);
		if (waiting) return waiting;
		const check = await checkConflictAuthorization(grant, t, this.#r.keyOf);
		if (!check.ok) return `bad conflict grant (${WHY[check.reason]})`;
		const session = await this.#r.sessions.ticketSession(id);
		const base = session && (await this.#r.starts.baseToMerge(session, t));
		if (!session || !base)
			return "the ticket's session or branch is no longer as handed in";
		const entry = this.accepting.get(id);
		if (entry) entry.back = { grant, session, base };
		try {
			await this.#r.ticketCall(id, "runner", "accept", {
				result: "conflict",
				text: conflictBackText(conflict.base, conflict.files),
				authorization: grant,
			});
		} catch (e) {
			// No answer is not no: the hub may have moved it (and auto-start
			// started it) all the same. Unknown → go on; a start that finds it
			// still in review writes the 驗收 note below.
			const now = await this.#r.show(id).catch(() => undefined);
			if (now && now.ticket.authorization?.id !== grant.id) {
				if (entry) entry.back = undefined;
				return `the hub refused it: ${(e as Error).message}`;
			}
		}
		try {
			const { cwd } = await this.#r.starts.startPatiently(id);
			this.#r.log(
				`ticket ${ticketRef(id)}: sent back to ${session} on an Accept conflict`,
			);
			await this.#r.broadcast("session.created", { sessionId: session, cwd });
		} catch (e) {
			const why = (e as Error).message;
			// Auto-start took the held grant first: sent back all the same.
			if (entry?.back?.started) return undefined;
			this.#r.log(`ticket ${ticketRef(id)} conflict return: ${why}`);
			// Nobody started it and it is still ready (a start that refused
			// blocked it already; the owner may have moved it): the grant dies
			// with this 驗收, so say so rather than leave it ready. 解除卡點
			// then still gets #33's small fix (conflictComeBack).
			const now = await this.#r.show(id).catch(() => undefined);
			// Waiting on a prerequisite the owner just added: it stays ready.
			if (
				now?.ticket.status === "ready" &&
				!(e instanceof WaitingOnPrerequisites)
			)
				await this.#r.starts.refuse(
					id,
					`Could not start after the conflict send-back: ${why}`,
				);
			// Still in review (the hub did not move it): the 驗收 note says so.
			else if (now?.ticket.status === "review")
				return `could not start: ${why}`;
		}
		return undefined;
	}

	/**
	 * After 驗收: end the ticket's sessions here and remove their worktrees
	 * (squashed in now, so nothing is lost; a worktree with other work
	 * stays).
	 */
	async #closeTicketSessions(ticket: number) {
		for (const sid of await this.#r.sessions.ticketSessions(ticket)) {
			const r = await this.#r.sessions.close(sid).catch((e: Error) => e);
			if (r instanceof Error)
				this.#r.log(`ticket ${ticketRef(ticket)}: close ${sid}: ${r.message}`);
		}
	}
}
