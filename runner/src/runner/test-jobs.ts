import {
	checkAuthorization,
	checkConflictAuthorization,
	type DailyCloudRun,
	isConflictAuthorization,
	repoByName,
	type TestJobFrame,
	type TestKind,
	type Ticket,
	ticketRef,
	type WaitingTest,
} from "@fox/shared";
import { oneAtATime } from "../accept.ts";
import { runDaily } from "../daily.ts";
import {
	type CloudRun,
	runDailyCloud,
	runTestJobInCloud,
} from "../daily-cloud.ts";
import type { Runner } from "../runner.ts";
import type { IdSetFile } from "../store.ts";
import {
	dropTestRef,
	pushTestRef,
	runTestJob,
	snapshot,
	topOf,
} from "../test-job.ts";
import type { TestRunResult } from "../ticket-run.ts";
import { HubAway, TEST_WAIT_MS, WHY } from "./common.ts";

/** How often a waiting `ticket test` asks the hub about its job. */
const TEST_POLL_MS = 1000;

/** A test for the cloud came to a runner without a cloud task. */
const NO_CLOUD = "no Claude cloud task on this runner";

/** The wake-up's last words (FOX-161). */
const CONTINUE_TEXT = "Continue where you left off.";

/** The daily full test, the test jobs this runner takes, and its sessions' waits for theirs. */
export class TestJobs {
	readonly #r: Runner;

	constructor(r: Runner) {
		this.#r = r;
	}

	/** Ticket sessions that ended their turn for a test job (FOX-161), woken when it ends. */
	testWaits!: IdSetFile;
	/** The look at testWaits running now (one at a time). */
	#wakingTests = false;
	/** Repos whose daily full test is queued or running (FOX-70); a restart waits for them. */
	readonly dailyQueued = new Set<string>();

	/**
	 * The hub's daily timer asks for `repo`'s daily full test (FOX-70): no
	 * limit, quota or auto-start applies. One repo at a time; a repo already
	 * queued, one off this runner's list, or a restart under way is passed
	 * over. The record goes to the hub with op `daily.result` (retried for
	 * 10 minutes while the hub is away); main unmoved since `last` sends
	 * nothing. With `inCloud` the repo is only sent to this runner's Claude
	 * cloud task (FOX-278) and waited for, so it does not take the
	 * one-at-a-time place; without such a task here nothing runs.
	 */
	daily(repo: string, last?: string, inCloud?: true) {
		if (!repoByName(repo, this.#r.repos.list))
			return this.#r.log(
				`daily test: ${repo} is not on this runner's repo list`,
			);
		const o = this.#r.o;
		const cloud = inCloud && this.#cloudRun(repo, `daily test of ${repo}`);
		if (inCloud && !cloud)
			return this.#r.log(`daily test of ${repo}: ${NO_CLOUD}`);
		if (this.#r.restarting || this.dailyQueued.has(repo)) return;
		this.dailyQueued.add(repo);
		this.#r.busyChanged();
		const job = async () => {
			// The hub picks the cloud's runner without knowing its clones.
			const clone = cloud && (await this.#r.repos.cloneProblem(repo));
			if (clone) throw new Error(clone);
			const dir = this.#r.repos.dir(repo);
			const r = cloud
				? await runDailyCloud(dir, repo, cloud, last)
				: await runDaily(
						this.#r.sandbox,
						dir,
						repo,
						o.paths.stateDir,
						last,
						o.dailyTestTimeoutMs,
					);
			if (!r.ran) {
				this.#r.log(
					`daily test of ${repo}: ${r.reason ?? `main still at ${r.commit?.slice(0, 8)}, which has a record; skipped`}`,
				);
				return;
			}
			await this.#reportResult("daily.result", { ...r.result });
			this.#r.log(
				`daily test of ${repo} at ${r.result.commit.slice(0, 8)}: sent`,
			);
		};
		void (cloud ? job() : oneAtATime("daily", job))
			.catch((e) =>
				this.#r.log(`daily test of ${repo}: ${(e as Error).message}`),
			)
			.finally(() => {
				this.dailyQueued.delete(repo);
				this.#r.busyChanged();
				void this.#r.maybeRestart();
			});
	}

	/** What sends `repo`'s tests to this runner's Claude cloud task, logged as `what`; undefined without one. */
	#cloudRun(repo: string, what: string): CloudRun | undefined {
		const { dailyCloud, dailyCloudTimeoutMs, dailyCloudPollMs } = this.#r.o;
		return (
			dailyCloud && {
				task: dailyCloud,
				gitUrl: async () => {
					const set = await this.#r.repos.repoSettings(repo, true);
					if (!set.ok) throw new Error(set.error);
					return set.settings.url;
				},
				timeoutMs: dailyCloudTimeoutMs,
				pollMs: dailyCloudPollMs,
				log: (m) => this.#r.log(`${what}: ${m}`),
			}
		);
	}

	/**
	 * Sends the ticketless runner op `op` (a daily or test job's result),
	 * tried again every 3s while the hub is away, for up to 10 min.
	 */
	async #reportResult(op: string, args: Record<string, unknown>) {
		const until = Date.now() + 10 * 60_000;
		for (;;) {
			try {
				await this.#r.ticketCall(undefined, "runner", op, args);
				return;
			} catch (e) {
				if (!(e instanceof HubAway) || this.#r.stopped || Date.now() > until)
					throw e;
				await new Promise((res) => setTimeout(res, 3000));
			}
		}
	}

	/** Test jobs (FOX-122) running on this runner now: a restart waits for them. */
	readonly running = new Set<string>();

	/**
	 * The hub hands this runner a test job (FOX-122). The hub is not trusted
	 * with it: the job runs only if the ticket is running and the grant it
	 * carries is the owner's start grant of that ticket (signed by a device
	 * paired here, for this spec; any runner, spent or not), and only the
	 * commit its ref on fox-sync names. Anything else is refused before any
	 * fetch. The result (or why not) goes back with op `test.result`. A job
	 * marked `cloud` passes the same checks, then runs in this runner's Claude
	 * cloud task instead of here (FOX-322).
	 */
	async testJob(f: TestJobFrame) {
		this.running.add(f.job);
		this.#r.busyChanged();
		let answer: Record<string, unknown>;
		try {
			const problem = await this.#testJobProblem(f);
			const why = typeof problem === "string" ? problem : undefined;
			if (why) {
				this.#r.log(`test job ${f.job} (FOX-${f.ticket}): refused: ${why}`);
				answer = { error: `Refused by this runner: ${why}` };
				// Nothing fetched; only the job's ref on fox-sync goes.
				await topOf(this.#r.repos.dir(f.repo)).then(
					(top) => dropTestRef(top, f.job),
					() => {},
				);
			} else {
				const cloud = f.cloud && this.#cloudRun(f.repo, `test job ${f.job}`);
				const away =
					(typeof problem === "object" && problem.away) ||
					(await this.#testJobAway(f)) ||
					(f.cloud && !cloud && NO_CLOUD);
				if (away) {
					// Not this runner's to run: the hub hands it to another.
					this.#r.log(`test job ${f.job}: not here: ${away}`);
					answer = { unavailable: away };
				} else {
					const top = await topOf(this.#r.repos.dir(f.repo));
					this.#r.log(
						`test job ${f.job} (FOX-${f.ticket}, ${f.kind}): ${cloud ? "sending to the Claude cloud" : "running"}`,
					);
					const o = this.#r.o;
					const done: TestRunResult & { cloud?: DailyCloudRun } = cloud
						? await runTestJobInCloud(top, cloud, f)
						: await runTestJob(
								this.#r.sandbox,
								top,
								o.paths.stateDir,
								f,
								o.ticketTestTimeoutMs,
							);
					const { tail, cloud: ranIn, ...run } = done;
					answer = {
						result: run.ok ? run : { ...run, tail },
						...(ranIn && { cloud: ranIn }),
					};
					this.#r.log(`test job ${f.job}: ${run.ok ? "passed" : "failed"}`);
				}
			}
		} catch (e) {
			answer = { error: (e as Error).message };
			this.#r.log(`test job ${f.job}: ${(e as Error).message}`);
		}
		try {
			await this.#reportResult("test.result", { job: f.job, ...answer });
		} catch (e) {
			this.#r.log(
				`test job ${f.job}: result not sent: ${(e as Error).message}`,
			);
		} finally {
			this.running.delete(f.job);
			this.#r.busyChanged();
			void this.#r.maybeRestart();
		}
	}

	/**
	 * Why this runner refuses test job `f` (the hub is not trusted with it),
	 * or undefined. A repo off this runner's list is not a refusal but
	 * `#testJobAway`'s.
	 */
	async #testJobProblem(
		f: TestJobFrame,
	): Promise<string | { away: string } | undefined> {
		if (!repoByName(f.repo, this.#r.repos.list)) return undefined;
		const { ticket } = await this.#r.show(f.ticket, true);
		if (ticket.status !== "running")
			return `${ticketRef(f.ticket)} is not running`;
		// The grant covers the ticket's own repo only.
		if (ticket.repo !== f.repo)
			return `the job's repo ${f.repo} is not ${ticketRef(f.ticket)}'s (${ticket.repo})`;
		const g = f.authorization;
		const check = isConflictAuthorization(g)
			? await checkConflictAuthorization(g, ticket, this.#r.keyOf)
			: await checkAuthorization(g, ticket, this.#r.keyOf);
		if (check.ok) return undefined;
		// An overrule while the ticket runs changes the notes but not the
		// stored grant (re-signed only on review / ready): still the owner's
		// grant for this ticket and spec, enough to run its tests.
		if (check.reason === "notes") return undefined;
		// Signed by a device this runner is not paired with (yet): another
		// runner may know it.
		if (check.reason === "unknown-key") return { away: WHY[check.reason] };
		return WHY[check.reason];
	}

	/**
	 * Why test job `f` cannot run on this runner though it may elsewhere
	 * (restarting, the repo off its list or not cloned and not clonable
	 * here), or undefined. A repo with no clone yet (FOX-128) is cloned
	 * here first, from its signed settings, as a ticket start does.
	 */
	async #testJobAway(f: TestJobFrame): Promise<string | undefined> {
		if (this.#r.restarting || this.#r.stopped)
			return "this runner is restarting";
		if (this.#r.shutdown.preparing)
			return "this runner's machine is about to shut down";
		if (this.#r.update.pausing) return "this runner is about to update";
		if (!repoByName(f.repo, this.#r.repos.list))
			return `${f.repo} is not on this runner's repo list`;
		return this.#r.repos.cloneProblem(f.repo);
	}

	/**
	 * `ticket test` as a hub job (FOX-122): a commit of the worktree at `top` as it is, pushed
	 * to fox-sync's `refs/fox/test/<job>`, then the job, then the wait.
	 */
	async sendTestJob(
		s: { id: string; ticket?: number },
		top: string,
		kind: TestKind,
		files?: string[],
		red?: boolean,
	) {
		const job = crypto.randomUUID();
		const commit = await snapshot(this.#r.sandbox, top, job);
		await pushTestRef(top, commit, job);
		try {
			await this.#r.ticketCall(s.ticket, s.id, "test.job", {
				job,
				kind,
				commit,
				...(files?.length && { files }),
			});
		} catch (e) {
			await dropTestRef(top, job);
			throw e;
		}
		return this.awaitTestJob(s, job, this.#r.o.testWaitMs ?? TEST_WAIT_MS, red);
	}

	/**
	 * Waits (≤ `testWaitMs`) for test job `job` of the session's ticket: its
	 * result with `job` and `ranOn` (a pass without its output tail), a
	 * refusal or failure to run as an error, or past the wait only `{job}`.
	 */
	async awaitTestJob(
		s: { id: string; ticket?: number },
		job: unknown,
		waitMs: number,
		red?: boolean,
	) {
		if (typeof job !== "string" || !job)
			throw new Error("ticket test wait JOB: the job id ticket test printed");
		const until = Date.now() + waitMs;
		let yieldTried = false;
		for (;;) {
			let st: {
				state?: string;
				ranOn?: string;
				result?: Record<string, unknown>;
				error?: string;
				waitingFor?: string[];
				yieldable?: boolean;
			} = {};
			try {
				st = (await this.#r.ticketCall(s.ticket, s.id, "test.status", {
					job,
				})) as typeof st;
			} catch (e) {
				if (!(e instanceof HubAway)) throw e;
			}
			if (st.state === "done") {
				if (st.error)
					throw new Error(
						`test job ${job}${st.ranOn ? ` on ${st.ranOn}` : ""}: ${st.error}`,
					);
				return { ...st.result, job, ranOn: st.ranOn };
			}
			if (st.yieldable && !yieldTried) {
				yieldTried = true;
				const y =
					(red && (await this.#deferRed(s, job))) ||
					(await this.#yieldTest(s, job));
				if (y) return y;
			}
			if (Date.now() >= until)
				return {
					job,
					...(st.ranOn && { ranOn: st.ranOn }),
					waiting: `test job ${job} is still ${st.state ?? "queued"}${st.waitingFor?.length ? ` (waiting for a runner that takes tests: ${st.waitingFor.join(", ")})` : ""}; it goes on: run ticket test wait ${job} for its result`,
				};
			await new Promise((r) => setTimeout(r, TEST_POLL_MS));
		}
	}

	/**
	 * FOX-161: the job waits for offline runners only. A ticket session this
	 * runner started with a verified authorization stops waiting: its ticket
	 * gives up its runner slot and the session is told to end its turn; the
	 * runner wakes it when the job ends (wakeTestWaits). Undefined: keep
	 * waiting (another session, or the hub said no).
	 */
	async #yieldTest(s: { id: string; ticket?: number }, job: string) {
		const m = await this.#r.sessions.authorizedTicketSession(s.id);
		if (!m || m.ticket !== s.ticket || !this.#r.used.has(m.authorization))
			return undefined;
		let y: { job: string; runners: string[] };
		try {
			y = (await this.#r.ticketCall(s.ticket, s.id, "test.yield", {
				job,
			})) as typeof y;
		} catch (e) {
			this.#r.log(`test job ${job}: no yield: ${(e as Error).message}`);
			return undefined;
		}
		await this.testWaits.add(s.id);
		return {
			job,
			waitingTest: `test job ${job} waits for ${y.runners.join(", ")}, which ${y.runners.length === 1 ? "is" : "are"} offline; this ticket gave up its runner slot meanwhile. End this turn now (in a subagent: report this and end; the ticket session then ends its turn too): the runner wakes the ticket session with the job's result once it ends.`,
		};
	}

	/**
	 * FOX-179: a feature ticket's RED e2e job waits for offline runners only:
	 * it stays queued and the session goes on to GREEN, the ticket keeping
	 * its slot; the hub keeps it as `redTest`, and the hand-in run's yield
	 * waits for it too. Undefined: the hub said no (another kind of ticket),
	 * so the ordinary yield follows.
	 */
	async #deferRed(s: { id: string; ticket?: number }, job: string) {
		let d: { job: string; commit: string; runners: string[] };
		try {
			d = (await this.#r.ticketCall(s.ticket, s.id, "test.defer", {
				job,
			})) as typeof d;
		} catch (e) {
			this.#r.log(`test job ${job}: not deferred: ${(e as Error).message}`);
			return undefined;
		}
		return {
			job,
			commit: d.commit,
			deferred: `RED test job ${job} (snapshot ${d.commit}) waits in the queue for ${d.runners.join(", ")}, offline; this ticket keeps its runner slot. Go on to GREEN without its result. Its result comes with the hand-in e2e run's (the runner wakes the session with both), or read it before handing in with ticket test wait ${job}.`,
		};
	}

	/**
	 * FOX-161: wakes each session waiting in testWaits whose job ended (or
	 * was lost with a hub restart) once the hub says its ticket has a slot
	 * on this runner again. Every testWakeMs, one look at a time.
	 */
	async wakeTestWaits() {
		if (this.#wakingTests || this.#r.stopped || !this.#r.hub.connected) return;
		if (this.#r.holding) return;
		this.#wakingTests = true;
		try {
			for (const id of this.testWaits.ids) await this.#wakeTestWait(id);
		} catch (e) {
			this.#r.log(`test waits: ${(e as Error).message}`);
		} finally {
			this.#wakingTests = false;
		}
	}

	async #wakeTestWait(sessionId: string) {
		const m = await this.#r.sessions.authorizedTicketSession(sessionId);
		if (!m) return this.testWaits.delete(sessionId);
		// Someone talks to it now: the next look.
		if (["busy", "waiting"].includes(this.#r.sessions.state(sessionId))) return;
		let text: string;
		let job: string;
		try {
			const { ticket } = (await this.#r.ticketCall(
				m.ticket,
				sessionId,
				"show",
				{},
			)) as { ticket: Ticket };
			const w = ticket.waitingTest;
			if (!w) return this.testWaits.delete(sessionId);
			job = w.job;
			const done = await this.#endedJobText(m.ticket, sessionId, w);
			if (!done) return;
			text = done;
			const { go } = (await this.#r.ticketCall(
				m.ticket,
				sessionId,
				"test.wake",
				{
					job,
				},
			)) as { go?: boolean };
			if (!go) return;
		} catch (e) {
			if (e instanceof HubAway) return;
			this.#r.log(`test wait of ${sessionId}: ${(e as Error).message}`);
			return this.testWaits.delete(sessionId);
		}
		await this.testWaits.delete(sessionId);
		try {
			await this.#r.sessions.send(sessionId, text);
		} catch (e) {
			const reason = (e as Error).message;
			this.#r.log(`wake ${sessionId}: ${reason}`);
			this.#r.errorStops.notSent(sessionId, text, reason);
			return;
		}
		this.#r.log(
			`woke ${sessionId} (ticket ${ticketRef(m.ticket)}), test job ${job}`,
		);
		await this.#r
			.ticketCall(m.ticket, sessionId, "progress", {
				text: `runner: test job ${job} ended; sent the session its result by itself.`,
			})
			.catch((e) =>
				this.#r.log(
					`ticket ${ticketRef(m.ticket)} progress: ${(e as Error).message}`,
				),
			);
	}

	/**
	 * The wake-up for the ticket's waited-for job (and its deferred RED job,
	 * FOX-179) once each ended or is gone; undefined while one still waits.
	 */
	async #endedJobText(ticket: number, sessionId: string, w: WaitingTest) {
		const main = await this.#jobEndText(ticket, sessionId, w.job, w.kind);
		if (main === undefined) return undefined;
		if (!w.red) return `${main} ${CONTINUE_TEXT}`;
		const red = await this.#jobEndText(ticket, sessionId, w.red, "e2e", true);
		if (red === undefined) return undefined;
		return `RED: ${red}\nHand-in run: ${main}\n${CONTINUE_TEXT} Criteria that already pass on the RED snapshot: handle them as the build document says.`;
	}

	/** One ended job's line of the wake-up (`red`: the deferred RED job); undefined while it waits. */
	async #jobEndText(
		ticket: number,
		sessionId: string,
		job: string,
		kind: TestKind,
		red = false,
	) {
		let st: {
			state?: string;
			commit?: string;
			result?: { ok?: boolean; pass?: number; fail?: number };
			error?: string;
			ranOn?: string;
		};
		try {
			st = (await this.#r.ticketCall(ticket, sessionId, "test.status", {
				job,
			})) as typeof st;
		} catch (e) {
			if (e instanceof HubAway || !/^no test job/.test((e as Error).message))
				throw e;
			return red
				? `Test job ${job} (${kind}) is lost (the hub restarted and forgot it), so its result is gone: before handing in, put the new tests on base and send them again with ticket test e2e --red --file F.`
				: `Test job ${job} (${kind}) is lost (the hub restarted and forgot it), so its result is gone: run ticket test ${kind === "e2e" ? "e2e --file F" : kind} again.`;
		}
		if (st.state !== "done") return undefined;
		const where = st.ranOn ? `, ran on ${st.ranOn}` : "";
		const snap = st.commit ? `, snapshot ${st.commit}` : "";
		const r = st.result;
		const what = st.error
			? `error: ${st.error}`
			: `${r?.ok ? "passed" : "failed"} (${r?.pass ?? 0} pass, ${r?.fail ?? 0} fail)`;
		return `Test job ${job} (${kind}${where}${snap}) has ended: ${what}. Full result: ticket test wait ${job}.`;
	}
}
