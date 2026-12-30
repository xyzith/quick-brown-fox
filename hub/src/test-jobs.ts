import {
	cloudOf,
	type DailyCloudRun,
	isCommit,
	isSessionId,
	isTestFiles,
	isTestKind,
	limitOf,
	MAX_TEST_FILES,
	type RunnerCaps,
	type RunnerId,
	type TestJobFrame,
	type TestKind,
	type TestPlace,
} from "@fox/shared";
import { TicketError } from "./tickets.ts";

/**
 * The test queue (FOX-122): `ticket test unit|e2e` of a ticket session is a
 * job the hub hands to the first runner in the owner's order that is
 * online, has the capability `test-<kind>` and a free test slot (its test
 * limit, apart from its ticket limit). The session's own runner gets no
 * preference. Memory only: a hub restart forgets the queue (the session's
 * wait then fails with "no such job").
 */

export interface TestJob {
	id: string;
	ticket: number;
	/** The ticket session that asked (the result is recorded as its run). */
	session: string;
	repo: string;
	commit: string;
	kind: TestKind;
	files?: string[];
	state: "queued" | "running" | "done";
	/** The runner it was handed to. */
	runner?: RunnerId;
	/** That runner's connection the job was sent on (`TestJobsOptions.conn`). */
	conn?: object;
	/** Its runner sends it to the Claude cloud (FOX-322); done: what is known of that run. */
	cloud?: DailyCloudRun;
	/** Runners that said it cannot run there (`unavailable`): not asked again. */
	skip?: RunnerId[];
	/** Done: the executor's TestRunResult, or why it refused. */
	result?: Record<string, unknown>;
	error?: string;
	/** When it was queued (hub clock, ms; FOX-161's yield waits from it). */
	queuedAt: number;
	/** Since when every runner that could take it was seen offline (FOX-161). */
	offlineSince?: number;
}

export interface TestJobsOptions {
	/** Runner ids in the owner's order. */
	order: () => RunnerId[];
	/** Connected and taking test jobs (not one preparing to shut down, FOX-262). */
	takesTests: (id: RunnerId) => boolean;
	/** The runner's current connection (an opaque token), if online. */
	conn: (id: RunnerId) => object | undefined;
	caps: () => Record<RunnerId, RunnerCaps>;
	/** The repos each runner does not handle (FOX-149); default none. */
	repoOff?: () => Record<RunnerId, readonly string[]>;
	/** Test jobs each runner runs at once. */
	limits: () => Record<RunnerId, number>;
	/** The ticket's stored start grant (sent with the job for the executor to check). */
	grantOf: (ticket: number) => unknown;
	/**
	 * The online runner, none of `skip`, that sends `repo`'s ticket e2e to the
	 * Claude cloud (FOX-322); default none.
	 */
	cloudRunner?: (
		repo: string,
		skip: readonly RunnerId[],
	) => RunnerId | undefined;
	/** Sends the job to that runner; false if it is not connected. */
	send: (id: RunnerId, f: TestJobFrame) => boolean;
	/** A job is done: record its run on the ticket. */
	finished: (job: TestJob) => void;
	/** A job ended, however (FOX-161: its ticket may wait for it). */
	ended?: (job: TestJob) => void;
	/** The hub clock (tests move it); default Date.now. */
	now?: () => number;
	log?: (m: string) => void;
}

/** Done jobs kept for `ticket test wait` (the oldest go first). */
const KEEP_DONE_JOBS = 200;

export class TestJobs {
	readonly #o: TestJobsOptions;
	/** Every job, oldest first (FIFO for the queued ones). */
	readonly #jobs = new Map<string, TestJob>();

	constructor(o: TestJobsOptions) {
		this.#o = o;
	}

	/** A session's job: checked, queued and handed out if a runner is free. */
	submit(ticket: number, session: string, args: Record<string, unknown>) {
		const { job, kind, commit, repo, files } = args;
		if (!isSessionId(job)) throw new TicketError("test.job: job is a UUID");
		if (this.#jobs.has(job)) throw new TicketError(`test job ${job} exists`);
		if (!isTestKind(kind)) throw new TicketError("test kind is unit or e2e");
		if (!isCommit(commit)) throw new TicketError("test.job: commit is a sha");
		if (typeof repo !== "string" || !repo)
			throw new TicketError("test.job: needs the repo");
		if (files !== undefined && (kind !== "e2e" || !isTestFiles(files)))
			throw new TicketError(
				`test files: an e2e run's list of 1–${MAX_TEST_FILES} paths`,
			);
		this.#jobs.set(job, {
			id: job,
			ticket,
			session,
			repo,
			commit,
			kind,
			...(files !== undefined && { files }),
			state: "queued",
			queuedAt: this.#now(),
		});
		this.dispatch();
		return { job };
	}

	/** What a session's `ticket test` / `ticket test wait` polls. */
	status(ticket: number, job: unknown): TestJob {
		const j = typeof job === "string" ? this.#jobs.get(job) : undefined;
		if (!j || j.ticket !== ticket)
			throw new TicketError(`no test job ${String(job)}`);
		return j;
	}

	/**
	 * The executor's answer (`result` or `error`), from the runner it went
	 * to only. `unavailable` (it cannot run there: restarting, the repo not
	 * clonable there) puts the job back in the queue for the other runners;
	 * with none left that could take it, it ends with that reason. A job sent
	 * to the Claude cloud (FOX-322) goes on only to another cloud task.
	 */
	finish(
		from: RunnerId,
		args: {
			job?: unknown;
			result?: unknown;
			error?: unknown;
			unavailable?: unknown;
			cloud?: unknown;
		},
	) {
		const j =
			typeof args.job === "string" ? this.#jobs.get(args.job) : undefined;
		if (j?.state !== "running" || j.runner !== from)
			throw new TicketError(`no running test job ${String(args.job)} here`);
		if (typeof args.unavailable === "string") {
			const why = args.unavailable.slice(0, 2000);
			j.skip = [...(j.skip ?? []), from];
			const caps = this.#o.caps();
			// A cloud job goes on only to another cloud task, never to a runner.
			const left = j.cloud
				? this.#cloudRunner(j.kind, j.repo, j.skip) !== undefined
				: this.#o.order().some((id) => this.#canTake(j, id, caps));
			this.#o.log?.(`test job ${j.id}: not on ${from}: ${why}`);
			if (left) {
				j.state = "queued";
				j.runner = undefined;
				j.conn = undefined;
				j.cloud = undefined;
				this.dispatch();
				return {};
			}
			args = { error: `No runner can run it (${from}: ${why})` };
		}
		j.state = "done";
		if (j.cloud) j.cloud = cloudOf(args.cloud) ?? {};
		if (typeof args.error === "string") j.error = args.error.slice(0, 2000);
		else if (typeof args.result === "object" && args.result !== null)
			j.result = args.result as Record<string, unknown>;
		else j.error = "the runner sent no result";
		this.#o.log?.(
			`test job ${j.id} (${j.kind}, ticket ${j.ticket}) on ${from}: ${j.error ?? (j.result?.ok ? "passed" : "failed")}`,
		);
		if (j.result) this.#o.finished(j);
		this.#o.ended?.(j);
		this.#prune();
		this.dispatch();
		return {};
	}

	/**
	 * Runner `from` says, right after it connected, which test jobs it is
	 * running (`test.running`). A job sent to it on an earlier connection
	 * that it does not name died with that runner process (a restart, a
	 * crash): it ends with an error, so its slot frees and the session's
	 * wait ends. Jobs sent on this connection are left alone (they may be
	 * on their way). Not requeued (FOX-122's scope).
	 */
	running(from: RunnerId, args: { jobs?: unknown }) {
		const jobs = Array.isArray(args.jobs) ? args.jobs : [];
		const conn = this.#o.conn(from);
		for (const j of this.#jobs.values())
			if (
				j.state === "running" &&
				j.runner === from &&
				j.conn !== conn &&
				!jobs.includes(j.id)
			) {
				j.state = "done";
				j.error =
					"the runner stopped before the job finished; run ticket test again";
				this.#o.log?.(`test job ${j.id} on ${from}: ${j.error}`);
				this.#o.ended?.(j);
			}
		this.#prune();
		this.dispatch();
		return {};
	}

	/** Hands queued jobs to free runners (FIFO; each to the first one in order that can). */
	dispatch() {
		const queued = [...this.#jobs.values()].filter((j) => j.state === "queued");
		if (!queued.length) return;
		const order = this.#o.order();
		const caps = this.#o.caps();
		const limits = this.#o.limits();
		const busy = this.#busy();
		let ended = false;
		for (const j of queued) {
			// FOX-322: to the cloud even with a runner free; no test slot is used.
			const cloudTo = this.#cloudRunner(j.kind, j.repo, j.skip);
			if (cloudTo) {
				this.#send(j, cloudTo, true);
				continue;
			}
			// No runner in the order takes it (its kind off everywhere, or
			// every one turned it down): it ends now rather than wait for
			// nothing.
			if (!order.some((id) => this.#canTake(j, id, caps))) {
				j.state = "done";
				j.error = this.#noRunner(j.kind, j.repo);
				this.#o.log?.(`test job ${j.id}: ${j.error}`);
				this.#o.ended?.(j);
				ended = true;
				continue;
			}
			const to = order.find(
				(id) =>
					this.#canTake(j, id, caps) &&
					(busy.get(id) ?? 0) < limitOf(limits, id) &&
					this.#o.takesTests(id),
			);
			if (!to) {
				this.#seeOffline(j);
				continue;
			}
			if (this.#send(j, to)) busy.set(to, (busy.get(to) ?? 0) + 1);
		}
		if (ended) this.#prune();
	}

	/**
	 * For a queued job: each runner in order that could take it and why it
	 * has not yet (offline, or its test slots full); empty when not queued.
	 * Told to the waiting session, so it knows what it waits for.
	 */
	waitingOn(j: TestJob): { runner: RunnerId; why: "offline" | "busy" }[] {
		if (j.state !== "queued") return [];
		const caps = this.#o.caps();
		const limits = this.#o.limits();
		const busy = this.#busy();
		return this.#o
			.order()
			.filter((id) => this.#canTake(j, id, caps))
			.map((id) => ({
				runner: id,
				why:
					this.#o.takesTests(id) && (busy.get(id) ?? 0) >= limitOf(limits, id)
						? "busy"
						: "offline",
			}));
	}

	/**
	 * The job's session may stop waiting and give up its ticket's runner
	 * slot (FOX-161): queued, and every runner that could take it offline
	 * (none busy: a busy one frees soon), both for `yieldMs` or longer. Seen
	 * on each runner change (dispatch) and each ask, so a runner that was
	 * busy and restarts counts as offline from then on, not since the job
	 * was queued.
	 */
	yieldable(j: TestJob, yieldMs: number): boolean {
		this.#seeOffline(j);
		return (
			j.offlineSince !== undefined &&
			this.#now() - Math.max(j.queuedAt, j.offlineSince) >= yieldMs
		);
	}

	/** Keeps `offlineSince`: set while every taker is offline, else cleared. */
	#seeOffline(j: TestJob) {
		const on = this.waitingOn(j);
		if (on.length && on.every((w) => w.why === "offline"))
			j.offlineSince ??= this.#now();
		else j.offlineSince = undefined;
	}

	#now() {
		return this.#o.now?.() ?? Date.now();
	}

	/** Running jobs per runner, less those that run in the Claude cloud. */
	#busy() {
		const busy = new Map<RunnerId, number>();
		for (const j of this.#jobs.values())
			if (j.state === "running" && j.runner && !j.cloud)
				busy.set(j.runner, (busy.get(j.runner) ?? 0) + 1);
		return busy;
	}

	/** Runner `id` has the job's capability and did not turn it down. */
	#canTake(j: TestJob, id: RunnerId, caps: Record<RunnerId, RunnerCaps>) {
		return !j.skip?.includes(id) && this.#takes(j.kind, j.repo, id, caps);
	}

	/** Runner `id` has the capability for `kind` and handles `repo`. */
	#takes(
		kind: TestKind,
		repo: string,
		id: RunnerId,
		caps: Record<RunnerId, RunnerCaps>,
	) {
		return (
			caps[id]?.[`test-${kind}`] !== false &&
			!this.#o.repoOff?.()[id]?.includes(repo)
		);
	}

	/** Who sends `repo`'s tests to the Claude cloud when they run there: e2e only. */
	#cloudRunner(kind: TestKind, repo: string, skip: readonly RunnerId[] = []) {
		return kind === "e2e" ? this.#o.cloudRunner?.(repo, skip) : undefined;
	}

	/** Why no runner in the order takes `repo`'s `kind` tests. */
	#noRunner(kind: TestKind, repo: string) {
		const ability = kind === "unit" ? "Unit tests" : "E2E tests";
		const caps = this.#o.caps();
		return this.#o.order().some((id) => caps[id]?.[`test-${kind}`] !== false)
			? `No runner with "${ability}" on handles ${repo}`
			: `No runner takes ${kind} tests (turn on "${ability}" in the Runners tab)`;
	}

	/** Where a ticket's `kind` tests of `repo` would run now: what `dispatch` goes by. */
	place(kind: TestKind, repo: string): TestPlace {
		const cloud = this.#cloudRunner(kind, repo);
		if (cloud !== undefined) return { cloud, runners: [] };
		const caps = this.#o.caps();
		const runners = this.#o
			.order()
			.filter((id) => this.#takes(kind, repo, id, caps))
			.map((id) => ({
				id,
				...(!this.#o.takesTests(id) && { offline: true as const }),
			}));
		if (!runners.length) return { runners, why: this.#noRunner(kind, repo) };
		return runners.every((r) => r.offline)
			? { runners, why: "The tests wait until one of them is online" }
			: { runners };
	}

	/** Hands `j` to runner `to`; false (still queued) if it is not connected. */
	#send(j: TestJob, to: RunnerId, cloud?: true): boolean {
		const sent = this.#o.send(to, {
			t: "test.job",
			job: j.id,
			ticket: j.ticket,
			repo: j.repo,
			commit: j.commit,
			kind: j.kind,
			...(j.files && { files: j.files }),
			...(cloud && { cloud }),
			authorization: this.#o.grantOf(j.ticket) ?? null,
		});
		if (!sent) return false;
		j.state = "running";
		j.runner = to;
		j.conn = this.#o.conn(to);
		if (cloud) j.cloud = {};
		this.#o.log?.(
			`test job ${j.id} (${j.kind}, ticket ${j.ticket}) → ${to}${cloud ? " (Claude cloud)" : ""}`,
		);
		return true;
	}

	#prune() {
		const done = [...this.#jobs.values()].filter((j) => j.state === "done");
		for (const j of done.slice(0, done.length - KEEP_DONE_JOBS))
			this.#jobs.delete(j.id);
	}
}
