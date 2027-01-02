import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	ANIMATION_MAX_BYTES,
	type Animation,
	type Artifact,
	approvalNote,
	artifactMissing,
	type Blocker,
	type BlockerImage,
	BOOKING_REASON_MAX,
	type Booking,
	type BookingHistory,
	blockerImagesProblem,
	bookingBaseline,
	bookingUsd,
	type ConceptLink,
	type Criterion,
	canonicalJson,
	cloudOf,
	type Decision,
	type DependencyInfo,
	dependencies,
	dependsOf,
	FOLLOWUP_STATUSES,
	type Followup,
	type FollowupClosed,
	type FollowupStatus,
	type FollowupView,
	followupFree,
	followupMatches,
	followupOf,
	followupsOf,
	followupViews,
	followupViewsOf,
	hasOpenQuestions,
	type ImageAttachment,
	imageCountProblem,
	imageProblem,
	isAuthorization,
	isCommit,
	isConflictAuthorization,
	isFollowupKind,
	isFollowupSeverity,
	isManualWhen,
	isPriority,
	isSessionId,
	isTestFiles,
	isTestKind,
	isUngraded,
	isUsd,
	kindOf,
	MANUAL_WHEN_LABEL,
	MAX_ARTIFACTS,
	MAX_FOLLOWUPS,
	MAX_MANUAL_STEPS,
	MAX_MERGE_FILES,
	MAX_SEEN,
	MAX_TEST_FILES,
	type ManualStep,
	type MotionImage,
	manualPending,
	manualStepsOf,
	mapPictures,
	matchesCommit,
	NOT_CONCEPT_PLANNER,
	notCheckedText,
	offListRepo,
	otherTicketText,
	overruleNotes,
	type PackedImage,
	type PlanningState,
	type Priority,
	parseDependsOn,
	parseFollowupRef,
	parseSpec,
	picksCandidate,
	plainImages,
	plannedIn,
	plannerOf,
	planningState,
	priorityOf,
	type Repo,
	type RunnerId,
	type RunnerUsage,
	reassignBlock,
	reassignText,
	repoOfLegacyPath,
	reviewChecked,
	SESSION_STATUSES,
	type ShownArtifact,
	type Squash,
	type StartGrant,
	specOf,
	subjectProblem,
	type TestRun,
	TICKET_STATUSES,
	type Ticket,
	type TicketAuthorization,
	type TicketEvent,
	type TicketMatches,
	type TicketRef,
	type TicketRow,
	type TicketSpec,
	type TicketStatus,
	type TicketStop,
	type TicketSummary,
	type TicketUsage,
	testRunNote,
	ticketRef,
	ticketSummary,
	USD_MAX,
	USER_TRANSITIONS,
	uncheckedCriteria,
	unpackImage,
	usdText,
	type WaitingTest,
	withAnswerImages,
	withoutImages,
} from "@fox/shared";
import {
	dropPictures,
	linkedPictures,
	PICTURES_TABLE,
	type Picture,
	savePictures,
} from "./pictures.ts";
import { listRepos, type RepoSource } from "./repos.ts";
import { SHOW_BUDGET } from "./show-fit.ts";
import { ticketRow } from "./ticket-row.ts";

export type Actor = "user" | "runner" | `session:${string}`;

/** A ticket doc plus its event log, in one SQLite file. */
export class TicketStore {
	/** A runner's display name, for event and error texts (the app sets it). */
	runnerName: (id: RunnerId) => string = (id) => id;
	/**
	 * Throws unless the concept has these goals and refs, and hears of each
	 * ticket that became done (FOX-215; the app sets all three: concepts are
	 * another store's).
	 */
	checkConcept: (link: ConceptLink) => void = () => {};
	/** The refs a link names, as they are now; ones deleted since are left out. */
	readRefs: (link: ConceptLink) => TicketRef[] = () => [];
	onDone: (t: Ticket) => void = () => {};
	readonly #db: DatabaseSync;
	readonly #now: () => string;
	readonly #repoSource: RepoSource;
	/** By ticket: a coming blocker's images (FOX-312) and what has come of the next one. */
	readonly #uploads = new Map<
		number,
		{ upload: string; images: BlockerImage[]; text: string }
	>();

	/**
	 * `repos`: the list a new or re-pointed ticket's repo must be on
	 * (the hub's RepoStore, read on each use; default empty: every repo
	 * is refused).
	 */
	constructor(
		path: string,
		now = () => new Date().toISOString(),
		repos: RepoSource = [],
	) {
		if (path !== ":memory:") {
			// Private: the WAL and shm files land next to it with the umask's mode.
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			chmodSync(dirname(path), 0o700);
		}
		this.#db = new DatabaseSync(path);
		this.#now = now;
		this.#repoSource = repos;
		this.#db.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE IF NOT EXISTS tickets (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				doc TEXT NOT NULL,
				images TEXT
			);
			CREATE TABLE IF NOT EXISTS blocker_images (
				ticket INTEGER PRIMARY KEY REFERENCES tickets(id),
				images TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS answer_images (
				ticket INTEGER NOT NULL REFERENCES tickets(id),
				at TEXT NOT NULL,
				images TEXT NOT NULL,
				PRIMARY KEY (ticket, at)
			);
			CREATE TABLE IF NOT EXISTS artifact_images (
				ticket INTEGER NOT NULL REFERENCES tickets(id),
				title TEXT NOT NULL,
				images TEXT NOT NULL,
				PRIMARY KEY (ticket, title)
			);
			${PICTURES_TABLE}
			CREATE TABLE IF NOT EXISTS ticket_refs (
				ticket INTEGER PRIMARY KEY REFERENCES tickets(id),
				refs TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				ticket INTEGER NOT NULL REFERENCES tickets(id),
				doc TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS events_ticket ON events(ticket);
			CREATE INDEX IF NOT EXISTS events_status ON events(ticket)
				WHERE json_extract(doc, '$.kind') = 'status';
			CREATE TABLE IF NOT EXISTS unbound_planners (
				session TEXT PRIMARY KEY
			);
		`);
		this.#migrateRepos();
	}

	get #repos(): readonly Repo[] {
		return listRepos(this.#repoSource);
	}

	/**
	 * FOX-59: tickets store the repo's name on the list. One stored with an
	 * absolute path (from before) gets the name the list maps it to
	 * (`repoOfLegacyPath`), keeping the path as `legacyRepo` so a grant
	 * signed over it still checks out on the runner; one the list does not
	 * map keeps its path (shown as off the list). Not an event, no
	 * updatedAt: nothing about the ticket changed for its owner.
	 */
	#migrateRepos() {
		const rows = this.#db
			.prepare(
				"SELECT doc FROM tickets WHERE json_extract(doc, '$.repo') LIKE '/%'",
			)
			.all();
		for (const r of rows) {
			const t = read(r.doc);
			const repo = repoOfLegacyPath(t.repo, this.#repos);
			if (!repo) continue;
			this.#db
				.prepare("UPDATE tickets SET doc = ? WHERE id = ?")
				.run(
					JSON.stringify({ ...t, repo: repo.name, legacyRepo: t.repo }),
					t.id,
				);
		}
	}

	close() {
		this.#db.close();
	}

	list(): Ticket[] {
		const history = this.#history();
		return this.#db
			.prepare("SELECT doc FROM tickets ORDER BY id DESC")
			.all()
			.map((r) => withBaseline(read(r.doc), history));
	}

	/**
	 * FOX-184: each session that created drafts still in draft (a planner,
	 * or a chat allowed to draft) → what those drafts wait for.
	 */
	planning(): Record<string, PlanningState> {
		const stories = new Map<string, string[]>();
		for (const t of this.list()) {
			if (t.status !== "draft") continue;
			const by = plannerOf(this.events(t.id));
			if (by) stories.set(by, [...(stories.get(by) ?? []), t.story]);
		}
		const out: Record<string, PlanningState> = {};
		for (const [session, list] of stories) {
			const p = planningState(list);
			if (p) out[session] = p;
		}
		return out;
	}

	/** The session that created ticket `id`, if one did. */
	plannerOf(id: number): string | undefined {
		return plannerOf(this.events(id));
	}

	/** FOX-195: how many drafts `session` created are still in draft. */
	openDrafts(session: string): number {
		return this.list().filter(
			(t) => t.status === "draft" && this.plannerOf(t.id) === session,
		).length;
	}

	/** The whole ticket, its images and its blocker's included (lists leave them out). */
	get(id: number): Ticket | undefined {
		const r = this.#db
			.prepare("SELECT doc, images FROM tickets WHERE id = ?")
			.get(id);
		if (!r) return undefined;
		const t = read(r.doc);
		t.images = r.images
			? (JSON.parse(String(r.images)) as ImageAttachment[])
			: [];
		const pics =
			t.blocker &&
			this.#db
				.prepare("SELECT images FROM blocker_images WHERE ticket = ?")
				.get(id);
		if (t.blocker && pics) t.blocker.images = linkedPictures(id, pics.images);
		return withBaseline(t, this.#history());
	}

	/** A picture of the ticket's blocker or artifacts, while it still has it (FOX-340). */
	picture(id: number, hash: string): Picture | undefined {
		return this.#db
			.prepare("SELECT type, data FROM pictures WHERE ticket = ? AND hash = ?")
			.get(id, hash) as Picture | undefined;
	}

	/** The images the owner sent with the answer to the blocker of `at` (FOX-218). */
	answerImages(id: number, at: string): ImageAttachment[] {
		const r = this.#db
			.prepare("SELECT images FROM answer_images WHERE ticket = ? AND at = ?")
			.get(id, at);
		if (!r)
			throw new TicketError(`no answer images of ${at} on ${ticketRef(id)}`);
		return JSON.parse(String(r.images)) as ImageAttachment[];
	}

	/** The artifacts of `t` its page shows, with their pictures (FOX-323). */
	shownArtifacts(t: Ticket): ShownArtifact[] {
		const images = new Map(
			this.#db
				.prepare("SELECT title, images FROM artifact_images WHERE ticket = ?")
				.all(t.id)
				.map((r) => [r.title, linkedPictures(t.id, r.images)]),
		);
		return (t.artifacts ?? [])
			.filter((a) => !a.gone)
			.map((a) => ({ ...a, images: images.get(a.title) ?? [] }));
	}

	/**
	 * The paths of every done ticket's artifacts in `repo`: what a runner looks
	 * for on its base after an Accept there (FOX-323).
	 */
	artifactPaths(repo: unknown): string[] {
		if (typeof repo !== "string" || !repo)
			throw new TicketError("artifact.paths needs repo");
		return [
			...new Set(
				this.#doneIn(repo)
					.flatMap((t) => t.artifacts ?? [])
					.map((a) => a.path),
			),
		];
	}

	/**
	 * What the runner found of them: an artifact whose path is gone is hidden,
	 * one whose path is back shows again; nothing is deleted and no event is
	 * written. Returns the tickets that changed.
	 */
	setArtifactPaths(args: Record<string, unknown>): number[] {
		const { repo, there, gone } = args;
		const paths = (v: unknown): v is string[] =>
			Array.isArray(v) && v.every((p) => typeof p === "string");
		if (typeof repo !== "string" || !repo || !paths(there) || !paths(gone))
			throw new TicketError("artifact.checked needs repo, there and gone");
		const changed: number[] = [];
		for (const t of this.#doneIn(repo)) {
			let differs = false;
			for (const a of t.artifacts ?? []) {
				if (a.gone && there.includes(a.path)) delete a.gone;
				else if (!a.gone && gone.includes(a.path)) a.gone = true;
				else continue;
				differs = true;
			}
			if (!differs) continue;
			this.#save(t, false);
			changed.push(t.id);
		}
		return changed;
	}

	#doneIn(repo: string): Ticket[] {
		return this.list().filter((t) => t.status === "done" && t.repo === repo);
	}

	/**
	 * The refs approved ticket `id` names, as they were when the owner approved
	 * it (FOX-272): what its session reads, whatever became of the concept
	 * since. None for a draft, or a ticket that names no ref.
	 */
	refs(id: number): TicketRef[] | undefined {
		const r = this.#db
			.prepare("SELECT refs FROM ticket_refs WHERE ticket = ?")
			.get(id);
		return r && (JSON.parse(String(r.refs)) as TicketRef[]);
	}

	/** `t` moves to `to`: out of draft its refs are kept, back to it dropped. */
	#keepRefs(t: Ticket, to: TicketStatus) {
		if (to === "draft")
			this.#db.prepare("DELETE FROM ticket_refs WHERE ticket = ?").run(t.id);
		else if (t.status === "draft" && t.concept?.refs?.length)
			this.#db
				.prepare("INSERT INTO ticket_refs (ticket, refs) VALUES (?, ?)")
				.run(t.id, JSON.stringify(this.readRefs(t.concept)));
	}

	/**
	 * The done tickets a booking's baseline comes from (FOX-196), the last done
	 * first: a done ticket's newest status event is its move to done, whatever
	 * was edited since (FOX-209).
	 */
	#history(): BookingHistory[] {
		return this.#db
			.prepare(
				`SELECT json_extract(doc, '$.weight') AS weight,
				        json_array_length(doc, '$.acceptance') AS criteria,
				        json_extract(doc, '$.costUsd') AS usd
				 FROM tickets
				 WHERE json_extract(doc, '$.status') = 'done'
				   AND json_extract(doc, '$.costUsd') > 0
				 ORDER BY (SELECT MAX(e.id) FROM events e
				           WHERE e.ticket = tickets.id
				             AND json_extract(e.doc, '$.kind') = 'status') DESC,
				          id DESC`,
			)
			.all()
			.map((r) => ({
				weight: r.weight as BookingHistory["weight"],
				criteria: Number(r.criteria),
				usd: Number(r.usd),
			}));
	}

	/**
	 * The list as the scheduler sees it (#46): a ready ticket that started
	 * before op `start` recorded `ranOn` (#6; its log has a move to running)
	 * is `home`'s (FOX-106: the first runner in the owner's order; none:
	 * left as it is).
	 */
	scheduled(home?: RunnerId): Ticket[] {
		const list = this.list();
		const homeless = list
			.filter((t) => t.status === "ready" && !t.ranOn)
			.map((t) => t.id);
		if (!homeless.length || home === undefined) return list;
		const started = new Set(
			this.#db
				.prepare(
					`SELECT DISTINCT ticket FROM events WHERE ticket IN (${homeless.map(() => "?").join(",")})
					 AND json_extract(doc, '$.kind') = 'status'
					 AND (json_extract(doc, '$.text') LIKE '% → running'
					      OR json_extract(doc, '$.text') LIKE '% → running:%')`,
				)
				.all(...homeless)
				.map((r) => Number(r.ticket)),
		);
		return list.map((t) => (started.has(t.id) ? { ...t, ranOn: home } : t));
	}

	events(id: number): TicketEvent[] {
		return this.#db
			.prepare("SELECT doc FROM events WHERE ticket = ? ORDER BY id")
			.all(id)
			.map((r) => JSON.parse(String(r.doc)));
	}

	create(spec: unknown, by: Actor, sessions: string[] = []): Ticket {
		const s = checked(spec);
		this.#listed(s.repo);
		const priority = priorityIn(spec) ?? "medium";
		const dependsOn = dependsIn(spec) ?? [];
		this.#checkDepends(undefined, dependsOn);
		const images = imagesIn(spec) ?? [];
		const at = this.#now();
		const draft: Omit<Ticket, "id"> = {
			title: s.title,
			repo: s.repo,
			story: s.story,
			acceptance: criteria(s.acceptance),
			kind: s.kind,
			images,
			status: "draft",
			weight: s.weight,
			priority,
			dependsOn,
			decisions: [],
			followups: [],
			manualSteps: [],
			tests: {},
			sessions: [...sessions],
			createdAt: at,
			updatedAt: at,
		};
		const r = this.#db.prepare("INSERT INTO tickets (doc) VALUES ('{}')").run();
		const t: Ticket = { id: Number(r.lastInsertRowid), ...draft };
		this.#save(t);
		this.#saveImages(t.id, images);
		this.#event(t.id, by, "created", t.title);
		return t;
	}

	/** Replace the spec. Only in draft: an approved spec is what gets built. */
	edit(id: number, spec: unknown, by: Actor): Ticket {
		const t = this.#must(id);
		if (t.status !== "draft")
			throw new TicketError(
				`ticket ${ticketRef(id)} is ${t.status}; move it back to draft to edit`,
			);
		const s = checked(spec);
		// An old draft off the list keeps its repo; it may not move to another.
		if (s.repo !== t.repo) this.#listed(s.repo);
		const priority = priorityIn(spec);
		const deps = dependsIn(spec);
		if (deps) this.#checkDepends(id, deps);
		const images = imagesIn(spec);
		const old = new Map(t.acceptance.map((c) => [c.text, c.e2e]));
		Object.assign(t, {
			title: s.title,
			repo: s.repo,
			story: s.story,
			weight: s.weight,
			// A body without kind (an older page) keeps the ticket's.
			kind: kindIn(spec) === undefined ? kindOf(t) : s.kind,
			// FOX-104: review checks are of the spec as it was; an edit drops them.
			acceptance: criteria(s.acceptance).map((c) => ({
				...c,
				e2e: old.get(c.text) ?? "pending",
			})),
		});
		if (images) {
			t.images = images;
			this.#saveImages(id, images);
		}
		this.#event(id, by, "edited", "spec edited");
		if (priority) this.#priority(t, priority, by);
		if (deps) this.#depends(t, deps, by);
		return this.#save(t);
	}

	/**
	 * Set the prerequisites, in any status. Not part of the spec, so a
	 * stored start authorization stays good. Unknown ids, the ticket itself
	 * and anything that would close a loop are refused.
	 */
	setDependsOn(id: number, dependsOn: unknown, by: Actor): Ticket {
		const t = this.#must(id);
		const deps = dependsIn({ dependsOn });
		if (!deps) throw new TicketError("dependsOn must be a list of ticket ids");
		this.#checkDepends(id, deps);
		this.#depends(t, deps, by);
		return this.#save(t);
	}

	/** Each prerequisite of ticket `id` as it is now (for the runner's brief). */
	dependenciesOf(t: Ticket): DependencyInfo[] {
		return dependencies(
			t,
			dependsOf(t).flatMap((d) => this.get(d) ?? []),
		);
	}

	#depends(t: Ticket, to: number[], by: Actor) {
		const from = dependsOf(t);
		if (from.join(",") === to.join(",")) return;
		const show = (l: number[]) =>
			l.length ? l.map(ticketRef).join(", ") : "(none)";
		this.#event(t.id, by, "depends", `Depends on: ${show(from)} → ${show(to)}`);
		t.dependsOn = to;
	}

	/** `deps` as the prerequisites of ticket `self` (undefined: not created yet). */
	#checkDepends(self: number | undefined, deps: number[]) {
		for (const d of deps) {
			if (d === self)
				throw new TicketError(
					`A ticket cannot depend on itself (${ticketRef(d)})`,
				);
			if (!this.get(d))
				throw new TicketError(`Prerequisite ${ticketRef(d)} does not exist`);
		}
		if (self === undefined) return; // nothing depends on a new ticket yet
		// A path from a new prerequisite back to `self` would be a loop.
		for (const d of deps) {
			const path = this.#pathTo(d, self, new Set());
			if (path)
				throw new TicketError(
					`Prerequisite ${ticketRef(d)} would make a loop: ${[self, ...path].map(ticketRef).join(" → ")}`,
				);
		}
	}

	/** Ticket ids from `from` to `to` along dependsOn, if there is a way. */
	#pathTo(from: number, to: number, seen: Set<number>): number[] | undefined {
		if (from === to) return [to];
		if (seen.has(from)) return undefined;
		seen.add(from);
		const t = this.get(from);
		for (const next of t ? dependsOf(t) : []) {
			const rest = this.#pathTo(next, to, seen);
			if (rest) return [from, ...rest];
		}
		return undefined;
	}

	/**
	 * Manual steps (FOX-75): added by the ticket session (op `manual`) or the
	 * owner, ticked off and deleted by the owner, in any status but
	 * cancelled. Not spec: a stored start grant stays good.
	 */
	addManualStep(id: number, args: Record<string, unknown>, by: Actor): Ticket {
		const t = this.#manualTicket(id);
		const when = args.when === undefined ? "before" : args.when;
		if (!isManualWhen(when))
			throw new TicketError("manual step when is before or after");
		if (t.manualSteps.length >= MAX_MANUAL_STEPS)
			throw new TicketError(
				`${ticketRef(id)} already has ${MAX_MANUAL_STEPS} manual steps (the limit)`,
			);
		const next =
			Math.max(0, ...t.manualSteps.map((m) => Number(m.id.slice(1)) || 0)) + 1;
		const step: ManualStep = {
			id: `M${next}`,
			title: argText(args, "title", 200, true, "manual step"),
			note: argText(args, "note", 10_000, true, "manual step"),
			when,
			by: by.startsWith("session:") ? by.slice("session:".length) : by,
			createdAt: this.#now(),
		};
		t.manualSteps.push(step);
		this.#event(
			id,
			by,
			"manual",
			`${step.id} added (${MANUAL_WHEN_LABEL[when]}): ${step.title}`,
		);
		return this.#save(t);
	}

	/** Tick manual step `mid` off (done) or back on. */
	setManualStepDone(id: number, mid: string, done: unknown, by: Actor): Ticket {
		const t = this.#manualTicket(id);
		const step = this.#manualStep(t, mid);
		if (typeof done !== "boolean")
			throw new TicketError("done must be true or false");
		if (done === Boolean(step.doneAt)) return t;
		if (done) step.doneAt = this.#now();
		else delete step.doneAt;
		this.#event(
			id,
			by,
			"manual",
			`${mid} ${done ? "done" : "back to not done"}`,
		);
		return this.#save(t);
	}

	/** Delete manual step `mid`; the others keep their ids. */
	deleteManualStep(id: number, mid: string, by: Actor): Ticket {
		const t = this.#manualTicket(id);
		const step = this.#manualStep(t, mid);
		t.manualSteps = t.manualSteps.filter((m) => m !== step);
		this.#event(id, by, "manual", `${mid} deleted: ${step.title}`);
		return this.#save(t);
	}

	#manualTicket(id: number): Ticket {
		const t = this.#must(id);
		if (t.status === "cancelled")
			throw new TicketError(
				`${ticketRef(id)} is cancelled; its manual steps cannot change`,
			);
		return t;
	}

	#manualStep(t: Ticket, mid: string): ManualStep {
		const step = t.manualSteps.find((m) => m.id === mid);
		if (!step)
			throw new TicketError(`${ticketRef(t.id)} has no manual step ${mid}`);
		return step;
	}

	/**
	 * Change the queue priority, in any status. Not part of the spec, so a
	 * stored start authorization stays good.
	 */
	setPriority(id: number, priority: unknown, by: Actor): Ticket {
		const t = this.#must(id);
		const p = priorityIn({ priority });
		if (!p) throw new TicketError("priority must be low, medium or high");
		this.#priority(t, p, by);
		return this.#save(t);
	}

	#priority(t: Ticket, to: Priority, by: Actor) {
		if (t.priority === to) return;
		this.#event(t.id, by, "priority", `${t.priority} → ${to}`);
		t.priority = to;
	}

	/**
	 * What the ticket is expected to cost (FOX-196), set by the owner in any
	 * status; null goes back to history's. Not part of the spec, so a stored
	 * start authorization stays good.
	 */
	setBooking(id: number, usd: unknown, by: Actor): Ticket {
		const t = this.#must(id);
		if (usd !== null && !isUsd(usd)) throw new TicketError(BAD_BOOKING);
		this.#booking(t, usd === null ? undefined : { usd, by: "owner" }, by);
		return this.#save(t);
	}

	#booking(t: Ticket, to: Booking | undefined, by: Actor) {
		if (canonicalJson(t.booking ?? {}) === canonicalJson(to ?? {})) return;
		const show = (usd: number | undefined) =>
			usd === undefined ? "none" : usdText(usd);
		const from = show(bookingUsd(t));
		t.booking = to;
		this.#event(
			t.id,
			by,
			"booking",
			`${from} → ${show(bookingUsd(t))}${to ? "" : " (from history)"}${to?.reason ? `: ${to.reason}` : ""}`,
		);
	}

	/** A planner session records a new draft; it is listed in its sessions. */
	draftCreate(session: string, spec: unknown): Ticket {
		if (this.#isUnbound(session))
			throw new TicketError(
				"this planner was opened for a followup another planner already took; it is not tied to it and will be closed: do not record a draft, tell the owner",
			);
		const booking = bookingIn(spec);
		const goals = idsIn(spec, "goals");
		const refs = idsIn(spec, "refs");
		const { concept } = spec as { concept?: number };
		if ((goals || refs) && concept === undefined)
			throw new TicketError(NOT_CONCEPT_PLANNER);
		const link = concept !== undefined && {
			id: concept,
			goals: goals ?? [],
			...(refs && { refs }),
		};
		if (link) this.checkConcept(link);
		const by = `session:${session}` as const;
		const followups = idsIn(spec, "followups") ?? [];
		const { repo } = spec as { repo?: string };
		for (const ref of followups) this.#linkable(ref, session, repo);
		const t = this.create(spec, by, [session]);
		this.#linkFollowups(followups, session, t);
		if (!booking && !link) return t;
		if (link) t.concept = link;
		if (booking) this.#booking(t, booking, by);
		return this.#save(t);
	}

	/**
	 * 轉成草稿: the owner started planner `session` for followup `fid` of
	 * ticket `id`. Refused for a followup already converted or being planned.
	 * If that planner already created a draft no other followup took (it
	 * was quick), the followup is converted to it at once.
	 */
	planFollowup(id: number, fid: string, session: unknown): Ticket {
		if (!isSessionId(session))
			throw new TicketError("session must be a session id");
		const t = this.#must(id);
		const f = followupOf(t, fid);
		if (!f)
			throw new TicketError(`ticket ${ticketRef(id)} has no followup ${fid}`);
		const all = this.list();
		// Drafts this planner created, oldest first (list() is newest first).
		const own = all
			.filter(
				(d) =>
					d.sessions.includes(session) &&
					plannerOf(this.events(d.id)) === session,
			)
			.reverse();
		const claimed = new Set(
			all.flatMap((x) => x.followups.map((y) => y.convertedTo)),
		);
		// Its drafts no followup took.
		const loose = own.filter((d) => !claimed.has(d.id));
		// Refused (a taken followup, or a planner on another one): the runner
		// interrupts and closes this planner (session.close interrupt); until
		// then (also across a hub restart) its draft.create is refused, and a
		// draft it made already says it belongs to no followup.
		const refuse = (why: string) => {
			const fresh = this.#db
				.prepare("INSERT OR IGNORE INTO unbound_planners (session) VALUES (?)")
				.run(session).changes;
			// Noted once: a repeated refused POST adds nothing.
			if (fresh)
				for (const d of loose)
					this.#event(
						d.id,
						"user",
						"followup",
						`This draft's planning was not bound to ${ticketRef(id)} ${fid} (${why}); it belongs to no followup`,
					);
			return new TicketError(
				why,
				loose.map((d) => d.id),
			);
		};
		if (this.#isUnbound(session))
			throw refuse(`${session} was refused before; it is being closed`);
		const other = this.#plannedBy(session, all);
		if (other && (other.t.id !== id || other.f.id !== fid))
			throw refuse(`${session} already plans another followup`);
		if (f.closed) throw refuse(`${fid} is ${f.closed.as}: reopen it first`);
		// The ticket it became was cancelled: it is open again.
		if (f.convertedTo && this.get(f.convertedTo)?.status === "cancelled")
			f.convertedTo = undefined;
		if (f.convertedTo !== undefined) {
			// Planning it again with the planner it was converted by: no-op.
			if (own.some((d) => d.id === f.convertedTo)) return t;
			throw refuse(`${fid} is already ticket ${ticketRef(f.convertedTo)}`);
		}
		// The same (resumed) planner again is fine; once it was closed, a
		// late repeat of the POST changes nothing.
		if (f.planning === session && f.planClosed) return t;
		if (!followupFree(f) && f.planning !== session)
			throw refuse(`${fid} is being planned in ${f.planning}`);
		const drafted = loose[0];
		if (drafted) this.#convert(t, f, drafted.id, "user");
		else {
			f.planning = session;
			f.planClosed = undefined;
			this.#event(id, "user", "followup", `${fid} being planned: ${session}`);
		}
		return this.#save(t);
	}

	/**
	 * Planner `session` recorded draft `draft`: the followup it plans (if
	 * any, and only on its first draft) becomes that ticket. → the
	 * followup's ticket id, when one changed.
	 */
	followupDrafted(session: string, draft: number): number | undefined {
		const p = this.#plannedBy(session);
		if (!p) return undefined;
		this.#convert(p.t, p.f, draft, `session:${session}`);
		this.#save(p.t);
		return p.t.id;
	}

	/**
	 * Planner `session` was closed: a followup it planned without a draft
	 * can be converted again (if the planner is resumed and drafts first,
	 * that draft still counts). → the followup's ticket id, when one changed.
	 */
	plannerClosed(session: string): number | undefined {
		// A refused planner that is gone has nothing left to refuse.
		this.#db
			.prepare("DELETE FROM unbound_planners WHERE session = ?")
			.run(session);
		const p = this.#plannedBy(session);
		if (!p || p.f.planClosed) return undefined;
		p.f.planClosed = true;
		this.#event(
			p.t.id,
			"runner",
			"followup",
			`${p.f.id} planning closed without a draft`,
		);
		this.#save(p.t);
		return p.t.id;
	}

	#convert(t: Ticket, f: Followup, draft: number, by: Actor) {
		f.convertedTo = draft;
		f.closed = undefined;
		f.planning = undefined;
		f.planClosed = undefined;
		this.#event(t.id, by, "followup", `${f.id} → ${ticketRef(draft)}`);
	}

	/** Followup `ref`, with its ticket as stored (save that one) and what it is now. */
	#followup(ref: unknown): { t: Ticket; f: Followup; view: FollowupView } {
		const at = parseFollowupRef(ref);
		if (!at)
			throw new TicketError(
				`${JSON.stringify(ref)} is not a followup: write it like FOX-7/F2`,
			);
		const t = this.#must(at.ticket);
		const view = followupViewsOf(t, this.list()).find((v) => v.f.id === at.fid);
		if (!view)
			throw new TicketError(
				`ticket ${ticketRef(at.ticket)} has no followup ${at.fid}`,
			);
		return { t, f: view.f, view };
	}

	/** Throws unless `session` may link followup `ref` to its draft in `repo`. */
	#linkable(
		ref: string,
		session: string,
		repo: string | undefined,
		draft?: number,
	) {
		const { t, f, view } = this.#followup(ref);
		if (t.repo !== repo)
			throw new TicketError(`followup ${view.ref} is of another repo`);
		if (f.convertedTo === draft && draft !== undefined) return;
		if (view.status !== "open")
			throw new TicketError(notOpen(view, "only an open one can be linked"));
		refusePlanned(view, session);
	}

	/** FOX-362: `session`'s draft `d` is to fix these (`#linkable`) followups. */
	#linkFollowups(refs: string[], session: string, d: Ticket) {
		for (const ref of refs) {
			const { t, f } = this.#followup(ref);
			if (f.convertedTo === d.id) continue;
			this.#convert(t, f, d.id, `session:${session}`);
			this.#save(t);
		}
	}

	/** The followups ticket `id` was made from, for its page. */
	followupsInto(id: number): { ref: string; ticket: number; title: string }[] {
		return followupViews(this.list())
			.filter((v) => v.f.convertedTo === id)
			.map((v) => ({ ref: v.ref, ticket: v.origin.id, title: v.f.title }));
	}

	/**
	 * FOX-362: a session's `ticket followup list`: of `args.repo` (a listed
	 * name, or "all"), else of ticket `own`'s repo. Without `args.status`,
	 * those a session can still meet again (`canMeet`).
	 */
	sessionFollowups(args: Record<string, unknown>, own?: number): FollowupRow[] {
		const repo = this.#repoArg("ticket followup list", args.repo, own);
		const { status } = args;
		if (
			status !== undefined &&
			status !== "all" &&
			!FOLLOWUP_STATUSES.includes(status as FollowupStatus)
		)
			throw new TicketError(
				`--status is one of ${FOLLOWUP_STATUSES.join(", ")}, all`,
			);
		const query = queryArg(args.query);
		return fitRows(
			followupViews(this.list())
				.filter(
					(v) =>
						(repo === "all" || v.origin.repo === repo) &&
						(status === undefined
							? canMeet(v)
							: status === "all" || v.status === status) &&
						(args.ungraded !== true || isUngraded(v)) &&
						(!query || followupMatches(v, query)),
				)
				.map(followupRow),
		);
	}

	/**
	 * FOX-362: ticket `own`'s session met followup `args.ref` again. It may
	 * raise it to severe, which also reopens an acceptable one, never lower
	 * it. → the followup's ticket.
	 */
	followupSeen(
		own: number,
		session: string,
		args: Record<string, unknown>,
	): Ticket {
		const { t, f, view } = this.#followup(args.ref);
		if (t.repo !== this.#must(own).repo)
			throw new TicketError(`followup ${view.ref} is of another repo`);
		if (!canMeet(view))
			throw new TicketError(
				notOpen(
					view,
					view.status === "merged"
						? "record it on that one"
						: "if the problem is back, record it as a new followup",
				),
			);
		const { severity } = args;
		if (severity !== undefined && severity !== "severe")
			throw new TicketError(
				"meeting a followup again can only raise it to severe, never lower it",
			);
		const note = argText(args, "note", 2000, true, "followup seen");
		const seen = f.seen ?? [];
		if (seen.length >= MAX_SEEN)
			throw new TicketError(
				`followup ${view.ref} was already met ${MAX_SEEN} times`,
			);
		f.seen = [...seen, { ticket: own, by: session, at: this.#now(), note }];
		const raised = severity === "severe" && f.severity !== "severe";
		if (raised) {
			this.#grade(f, severity);
			f.closed = undefined;
		}
		this.#event(
			t.id,
			`session:${session}`,
			"followup",
			`${f.id} met again by ${ticketRef(own)}${raised ? ", raised to severe" : ""}: ${note}`,
		);
		return this.#save(t);
	}

	/**
	 * FOX-362: what the triage session of `repo` does to a followup of that
	 * repo (the runner names the repo its session was opened for). → the
	 * followup's ticket.
	 */
	triageFollowup(
		session: string,
		repo: unknown,
		op: string,
		args: Record<string, unknown>,
	): Ticket {
		const { t, f, view } = this.#followup(args.ref);
		if (t.repo !== repo)
			throw new TicketError(
				`followup ${view.ref} is of another repo than this triage session's`,
			);
		const by = `session:${session}` as const;
		if (op === "followup.grade") {
			if (view.status !== "open" && view.status !== "converted")
				throw new TicketError(notOpen(view, "its grade stays"));
			this.#grade(f, args.severity);
			f.effect = argText(args, "effect", 2000, true, "followup grade");
			const why = argText(args, "reason", 2000, false, "followup grade");
			f.gradeReason = why || undefined;
			this.#event(
				t.id,
				by,
				"followup",
				`${f.id} graded ${f.severity}: ${f.effect}${why ? ` (${why})` : ""}`,
			);
			return this.#save(t);
		}
		if (view.status !== "open")
			throw new TicketError(notOpen(view, "nothing to do"));
		refusePlanned(view);
		if (op === "followup.fixed")
			return this.#close(t, f, by, {
				as: "fixed",
				reason: argText(args, "reason", 2000, true, "followup fixed"),
			});
		if (op !== "followup.merge") throw new TicketError(`unknown op ${op}`);
		const into = this.#followup(args.into).view;
		if (into.ref === view.ref)
			throw new TicketError("a followup cannot be merged into itself");
		if (into.origin.repo !== repo)
			throw new TicketError(`followup ${into.ref} is of another repo`);
		if (!canMeet(into))
			throw new TicketError(notOpen(into, "nothing can be merged into it"));
		if (f.severity === "severe" && into.f.severity !== "severe")
			throw new TicketError(
				`${view.ref} is severe and ${into.ref} is not: grade ${into.ref} severe first`,
			);
		return this.#close(t, f, by, {
			as: "merged",
			into: into.ref,
			reason: argText(args, "reason", 2000, true, "followup merge"),
		});
	}

	/**
	 * FOX-362: the owner's own change: `{severity}`, or `{state}` = fixed,
	 * acceptable or open again (from any of them, and from merged).
	 */
	setFollowup(id: number, fid: string, body: Record<string, unknown>): Ticket {
		const { t, f, view } = this.#followup(`${ticketRef(id)}/${fid}`);
		if (body.severity !== undefined) {
			this.#grade(f, body.severity);
			this.#event(id, "user", "followup", `${f.id} set to ${f.severity}`);
			return this.#save(t);
		}
		const { state } = body;
		if (state === "open") {
			if (view.status === "open") return t;
			if (view.status === "converted")
				throw new TicketError(notOpen(view, "cancel that ticket instead"));
			// Fixed by its ticket: that one no longer stands for it.
			const to = f.convertedTo && this.get(f.convertedTo)?.status;
			if (to === "done") f.convertedTo = undefined;
			f.closed = undefined;
			this.#event(id, "user", "followup", `${f.id} reopened`);
			return this.#save(t);
		}
		if (state !== "fixed" && state !== "acceptable")
			throw new TicketError("state is open, fixed or acceptable");
		if (view.status !== "open")
			throw new TicketError(notOpen(view, "reopen it first"));
		return this.#close(t, f, "user", { as: state });
	}

	#grade(f: Followup, severity: unknown) {
		if (!isFollowupSeverity(severity)) throw new TicketError(SEVERITY_ERROR);
		// The reason given for another grade says nothing about this one.
		if (severity !== f.severity) f.gradeReason = undefined;
		f.severity = severity;
	}

	#close(
		t: Ticket,
		f: Followup,
		by: Actor,
		how: Pick<FollowupClosed, "as" | "into" | "reason">,
	): Ticket {
		f.closed = { ...how, by, at: this.#now() };
		// A draft its planner still makes no longer takes it.
		f.planning = undefined;
		f.planClosed = undefined;
		this.#event(
			t.id,
			by,
			"followup",
			`${f.id} ${how.as}${how.into ? ` into ${how.into}` : ""}${how.reason ? `: ${how.reason}` : ""}`,
		);
		return this.#save(t);
	}

	/** A planner 轉成草稿 refused (until it is closed). */
	#isUnbound(session: string): boolean {
		return !!this.#db
			.prepare("SELECT 1 FROM unbound_planners WHERE session = ?")
			.get(session);
	}

	/** The followup planner `session` plans, with its ticket. */
	#plannedBy(
		session: string,
		all = this.list(),
	): { t: Ticket; f: Followup } | undefined {
		for (const t of all) {
			const f = t.followups.find((x) => x.planning === session);
			if (f) return { t, f };
		}
		return undefined;
	}

	/**
	 * A planner session updates a draft: the given spec fields replace the
	 * current ones. Refused once the ticket left draft (approval is the user's).
	 */
	draftUpdate(id: number, session: string, fields: unknown): Ticket {
		const t = this.#must(id);
		if (t.status !== "draft")
			throw new TicketError(
				`ticket ${ticketRef(id)} is ${t.status}; only a draft can be updated`,
			);
		const o =
			typeof fields === "object" && fields !== null && !Array.isArray(fields)
				? (fields as Record<string, unknown>)
				: {};
		const priority = priorityIn(o);
		const deps = dependsIn(o);
		const booking = bookingIn(o);
		const goals = idsIn(o, "goals");
		const refs = idsIn(o, "refs");
		const followups = idsIn(o, "followups") ?? [];
		if (followups.length && plannerOf(this.events(id)) !== session)
			throw new TicketError(
				`${ticketRef(id)} was not created by this session: a followup is linked only to a draft of its own`,
			);
		// The repo the draft will have: this update may change it.
		const repo = typeof o.repo === "string" ? o.repo : t.repo;
		for (const ref of followups) this.#linkable(ref, session, repo, id);
		if (goals || refs) {
			if (!t.concept)
				throw new TicketError(
					`${ticketRef(id)} is linked to no concept, so it cannot name goals or refs`,
				);
			this.checkConcept({ id: t.concept.id, goals: goals ?? [], refs });
		}
		const given = Object.fromEntries(
			UPDATE_KEYS.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]),
		);
		if (
			!Object.keys(given).length &&
			!priority &&
			!deps &&
			!booking &&
			!goals &&
			!refs &&
			!followups.length
		)
			throw new TicketError(
				`no spec fields to update (${UPDATE_KEYS.join(", ")}, priority, dependsOn, booking, goals, refs, followups)`,
			);
		const current: TicketSpec = {
			title: t.title,
			repo: t.repo,
			story: t.story,
			acceptance: t.acceptance.map((c) => c.text),
			weight: t.weight,
			kind: kindOf(t),
		};
		const by = `session:${session}` as const;
		let edited: Ticket;
		if (Object.keys(given).length)
			edited = this.edit(
				id,
				{ ...current, ...given, priority, dependsOn: deps },
				by,
			);
		else {
			if (deps) this.setDependsOn(id, deps, by);
			edited = priority ? this.setPriority(id, priority, by) : this.#must(id);
		}
		if (booking) {
			this.#booking(edited, booking, by);
			this.#save(edited);
		}
		for (const [key, ids] of Object.entries({ goals, refs })) {
			if (!ids || !edited.concept) continue;
			edited.concept[key as "goals" | "refs"] = ids;
			this.#event(id, by, "edited", `${key}: ${ids.join(", ") || "none"}`);
			this.#save(edited);
		}
		this.#linkFollowups(followups, session, edited);
		if (edited.sessions.includes(session)) return edited;
		edited.sessions.push(session);
		return this.#save(edited);
	}

	/**
	 * A status change by the user (USER_TRANSITIONS). A move to ready needs
	 * the owner's signed start authorization for the ticket as it is now;
	 * the hub only checks its shape and hash (it cannot check the signature)
	 * and stores it for the runner, which checks everything. The images of an
	 * answer to a blocker (FOX-218) join the spec that grant signs.
	 */
	setStatusByUser(
		id: number,
		to: TicketStatus,
		note?: string,
		authorization?: unknown,
		opts: { unmerged?: boolean; images?: unknown } = {},
	): Ticket {
		const t = this.#must(id);
		if (!USER_TRANSITIONS[t.status]?.includes(to))
			throw new TicketError(
				`cannot move ticket ${ticketRef(id)} from ${t.status} to ${to}`,
			);
		// Handed-in work goes through 驗收 (merge + deploy); "done" by hand
		// only when the owner says so explicitly (a stale page cannot).
		if (t.status === "review" && to === "done" && t.delivery && !opts.unmerged)
			throw new TicketError(
				"This ticket has a handed-in branch: press Accept (merge + deploy). To finish it without a merge, use Mark done (no merge). If you do not see these buttons, reload the page.",
			);
		// FOX-75: no way past an open 驗收前 step, 標記完成 included.
		const before = manualPending(t, "before").length;
		if (t.status === "review" && to === "done" && before)
			throw new TicketError(
				`${before} manual step(s) before accept not done yet: tick (or delete) them first`,
			);
		if (t.status === "draft" && to === "ready" && hasOpenQuestions(t.story))
			throw new TicketError(
				`${ticketRef(id)} still has open questions in its story: finish planning first`,
			);
		const images = imagesIn(opts, "message");
		if (images?.length) {
			if (t.status !== "blocked" || to !== "ready" || !picksCandidate(t))
				throw new TicketError(
					"only an answer to candidate pictures takes images",
				);
			t.answerImages = withAnswerImages(t, sha256(images));
		}
		if (to === "ready") this.#authorize(t, authorization);
		else {
			t.authorization = undefined;
			t.approvedAt = undefined;
		}
		if (images?.length && t.blocker)
			this.#db
				.prepare(
					"INSERT INTO answer_images (ticket, at, images) VALUES (?, ?, ?)",
				)
				.run(id, t.blocker.at, JSON.stringify(images));
		this.#keepRefs(t, to);
		// Cancelling discarded the work: what a new start makes is recorded anew.
		if (t.status === "cancelled") {
			delete t.artifacts;
			this.#db
				.prepare("DELETE FROM artifact_images WHERE ticket = ?")
				.run(t.id);
			this.#db
				.prepare("DELETE FROM pictures WHERE ticket = ? AND artifact <> ''")
				.run(t.id);
		}
		return this.#status(t, to, "user", note);
	}

	/**
	 * Repo `repo` is being deleted (FOX-134): cancels its drafts and returns
	 * their ids. Refused, with nothing changed, while it has a ticket that is
	 * neither a draft nor finished.
	 */
	cancelRepoDrafts(repo: string): number[] {
		const open = this.list().filter(
			(t) => t.repo === repo && t.status !== "done" && t.status !== "cancelled",
		);
		const blocking = open.filter((t) => t.status !== "draft");
		if (blocking.length)
			throw new TicketError(
				`Cannot delete ${repo}: finish or cancel its open tickets first: ${blocking
					.map((t) => `${ticketRef(t.id)} ${t.title} (${t.status})`)
					.join(", ")}`,
			);
		for (const t of open)
			this.setStatusByUser(t.id, "cancelled", `repo ${repo} deleted`);
		return open.map((t) => t.id);
	}

	#authorize(t: Ticket, auth: unknown, notes = overruleNotes(t)) {
		if (auth === undefined)
			throw new TicketError(
				"moving a ticket to ready needs a signed start authorization",
			);
		if (!isAuthorization(auth))
			throw new TicketError("not a start authorization for this ticket");
		this.#authorizeGrant(t, auth, notes);
	}

	/** Stores a start grant after checking its ticket, spec hash and notes. */
	#authorizeGrant(t: Ticket, auth: StartGrant, notes = overruleNotes(t)) {
		if (auth.body.ticket !== t.id)
			throw new TicketError("not a start authorization for this ticket");
		if (auth.body.specHash !== hashSpec(t))
			throw new TicketError(
				"the authorization was signed for another version of the spec; reload and approve again",
			);
		if (canonicalJson(auth.body.notes ?? {}) !== canonicalJson(notes))
			throw new TicketError(
				"the authorization does not carry the current overrule notes",
			);
		t.authorization = auth;
		t.approvedAt = this.#now();
	}

	reviewDecision(
		id: number,
		decisionId: string,
		review: "accepted" | "overruled",
		note?: string,
		authorization?: unknown,
	): Ticket {
		const t = this.#must(id);
		const d = t.decisions.find((x) => x.id === decisionId);
		if (!d)
			throw new TicketError(
				`no decision ${decisionId} on ticket ${ticketRef(id)}`,
			);
		if (review === "overruled" && !note?.trim())
			throw new TicketError("say what to do instead when overruling");
		const after = { ...d, review, ...(note && { note }) };
		// The note is an instruction to the next run: the owner signs it.
		const toReady =
			review === "overruled" && (t.status === "review" || t.status === "ready");
		if (toReady)
			this.#authorize(
				t,
				authorization,
				overruleNotes({
					decisions: t.decisions.map((x) => (x === d ? after : x)),
				}),
			);
		d.review = review;
		if (note) d.note = note;
		this.#event(
			id,
			"user",
			"review",
			`${decisionId} ${review}${note ? `: ${note}` : ""}`,
		);
		// Work handed in on an overruled reading goes back to be redone.
		if (toReady && t.status === "review")
			return this.#status(t, "ready", "user", `${decisionId} overruled`);
		return this.#save(t);
	}

	/**
	 * The runner refused to start the ticket (bad or used authorization). It
	 * stays blocked until the owner approves it again, which signs anew.
	 * `startText`: what the owner typed for a manual start.
	 */
	refuse(id: number, reason: string, startText?: string): Ticket {
		const t = this.#must(id);
		if (t.status === "done" || t.status === "cancelled")
			throw new TicketError(`ticket ${ticketRef(id)} is ${t.status}`);
		const need = reason.slice(0, 2000);
		const { images, comparisons, resources } = t.blocker ?? {};
		const blocker: Blocker = {
			at: this.#now(),
			by: "runner",
			where: "Start authorization",
			tried: "",
			need,
			...(comparisons && { comparisons }),
			...(resources && { resources }),
		};
		// #block would drop the pictures of the round the owner answered.
		if (images?.length) t.blocker = blocker;
		else this.#block(t, blocker);
		if (t.status !== "blocked")
			t.refusedText =
				[approvalNote(t), startText].filter(Boolean).join("\n") || undefined;
		t.authorization = undefined;
		t.approvedAt = undefined;
		this.#event(id, "runner", "blocker", `Start authorization: ${need}`);
		return this.#status(t, "blocked", "runner");
	}

	/**
	 * A manager session starts on the ticket, on runner `on` (kept as
	 * ranOn: a ticket a runner worked on goes back only to that runner).
	 */
	start(id: number, session: string, on?: RunnerId, agent?: string): Ticket {
		const t = this.#must(id);
		// FOX-65: once the owner moved it, the runner it left cannot take it
		// back with a start it made before (or while away).
		if (on && t.ranOn && t.ranOn !== on)
			throw new TicketError(
				`Ticket ${ticketRef(id)} was reassigned to ${this.runnerName(t.ranOn)}; it does not start on ${this.runnerName(on)}`,
			);
		if (t.status !== "ready")
			throw new TicketError(
				`ticket ${ticketRef(id)} is ${t.status}; approve it first`,
			);
		if (!t.sessions.includes(session)) t.sessions.push(session);
		t.blocker = undefined;
		if (on) t.ranOn = on;
		// FOX-177: the agent it ran with (its account and login).
		if (on && agent) t.agent = agent;
		return this.#status(t, "running", `session:${session}`);
	}

	/**
	 * The runner's word on a 驗收 (signed ticket.accept from the owner):
	 * `note` = a step along the way; `done` = merged (and deployed): review →
	 * done; `failed` = nothing more happened, it stays in review with why.
	 * `commit` = the ticket's commit on the base, once it is there.
	 */
	accept(id: number, args: Record<string, unknown>): Ticket {
		const t = this.#must(id);
		const text = String(args.text ?? "").slice(0, 10_000) || "(no details)";
		if (t.status !== "review")
			throw new TicketError(
				`ticket ${ticketRef(id)} is ${t.status}, not in review`,
			);
		if (isCommit(args.commit)) t.commit = args.commit;
		if (args.result === "done") return this.#status(t, "done", "runner", text);
		if (args.result === "conflict") return this.#conflictBack(t, text, args);
		this.#event(
			id,
			"runner",
			"progress",
			args.result === "failed" ? `Accept failed: ${text}` : `Accept: ${text}`,
		);
		return this.#save(t);
	}

	/**
	 * A 驗收 hit a merge conflict and the owner signed a conflict grant with
	 * it (FOX-35): review → ready by the runner, with that grant stored
	 * like any other (the runner, holding it for that 驗收 only, then starts
	 * the ticket's session on #33's small fix). Checked like a move to ready
	 * by the owner, plus the handed-in commit it was signed for. `text`
	 * (the runner's, naming the conflicted files) goes on the status event.
	 */
	#conflictBack(t: Ticket, text: string, args: Record<string, unknown>) {
		const g = args.authorization;
		if (!isConflictAuthorization(g))
			throw new TicketError("a conflict return needs the conflict grant");
		if (g.body.head !== t.delivery?.head)
			throw new TicketError(
				"the conflict grant was signed for another hand-in",
			);
		this.#authorizeGrant(t, g);
		return this.#status(t, "ready", "runner", text);
	}

	/**
	 * The squash commit a 驗收 made of the ticket's delivery, told before it
	 * goes anywhere (Ticket.squashes).
	 */
	addSquash(id: number, args: Record<string, unknown>): Ticket {
		const t = this.#must(id);
		const { commit, head } = args;
		if (!isCommit(commit) || !isCommit(head))
			throw new TicketError("squash needs commit and head");
		if (t.status !== "review" || t.delivery?.head !== head)
			throw new TicketError(
				`ticket ${ticketRef(id)} is not in review with ${head.slice(0, 8)}`,
			);
		// The runner asks again when the answer was lost.
		if (t.squashes?.some((s) => s.commit === commit)) return t;
		t.squashes = [...(t.squashes ?? []), { commit, head }];
		return this.#save(t);
	}

	/** Every squash commit recorded for the tickets of `repo` (its name on the list). */
	squashesIn(repo: unknown): Squash[] {
		if (typeof repo !== "string" || !repo)
			throw new TicketError("squashes needs repo");
		return this.list()
			.filter((t) => t.repo === repo)
			.flatMap((t) => t.squashes ?? []);
	}

	/**
	 * Review tickets with a delivery whose repo is `repo` (its name on the list): what
	 * the runner checks for conflicts when that repo's base moved on (#34).
	 */
	reviewsIn(repo: unknown) {
		if (typeof repo !== "string" || !repo)
			throw new TicketError("reviews needs repo");
		return this.list()
			.filter((t) => t.status === "review" && t.delivery && t.repo === repo)
			.map(({ id, status, repo, ranOn, delivery }) => ({
				id,
				status,
				repo,
				ranOn,
				delivery,
			}));
	}

	/**
	 * The runner's trial merge of the ticket's delivery into its repo's base
	 * (#34). Kept only for a ticket still in review with that same delivery
	 * head; anything else is refused (a stale check). No event: it is
	 * redone every time the base moves. `changed` false: the same result
	 * again, nothing written.
	 */
	setMergeCheck(
		id: number,
		args: Record<string, unknown>,
	): { ticket: Ticket; changed: boolean } {
		const t = this.#must(id);
		const { head, base, baseHead, files } = args;
		const sha = (v: unknown) =>
			typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
		if (!sha(head) || !sha(baseHead))
			throw new TicketError("merge.check needs head and baseHead commits");
		if (typeof base !== "string" || !base || base.length > 200)
			throw new TicketError("merge.check needs base (a branch name)");
		if (
			!Array.isArray(files) ||
			!files.every((f) => typeof f === "string" && f && f.length <= 1000)
		)
			throw new TicketError("merge.check needs files (paths)");
		if (t.status !== "review" || t.delivery?.head !== head)
			throw new TicketError(
				`ticket ${ticketRef(id)} is no longer in review with that hand-in`,
			);
		const check = {
			head: head as string,
			base,
			baseHead: baseHead as string,
			files: [...new Set(files as string[])].slice(0, MAX_MERGE_FILES),
		};
		const was = t.mergeCheck;
		if (
			was?.baseHead === check.baseHead &&
			was.base === check.base &&
			was.head === check.head &&
			was.files.join("\0") === check.files.join("\0")
		)
			return { ticket: t, changed: false };
		t.mergeCheck = { ...check, at: this.#now() };
		return { ticket: this.#save(t), changed: true };
	}

	/**
	 * FOX-161: the running ticket's session waits for test job `w.job`, whose
	 * runners are all offline; it gives up its runner slot meanwhile.
	 */
	waitTest(id: number, w: Omit<WaitingTest, "since" | "due">): Ticket {
		const t = this.#must(id);
		if (t.status !== "running")
			throw new TicketError(`${ticketRef(id)} is not running`);
		t.waitingTest = { ...w, since: this.#now() };
		return this.#save(t);
	}

	/**
	 * FOX-357: every ticket session runner `from` has stopped by an error now;
	 * its other tickets lose the mark. Returns the tickets that changed.
	 */
	setStops(from: RunnerId, stops: TicketStop[]): number[] {
		const changed: number[] = [];
		for (const t of this.list()) {
			if (t.ranOn !== from) continue;
			const s =
				t.status === "running" || t.status === "blocked"
					? stops.find(
							(x) => x.ticket === t.id && t.sessions.includes(x.sessionId),
						)
					: undefined;
			const stop = s && { sessionId: s.sessionId, reason: s.reason, at: s.at };
			if (canonicalJson(stop ?? null) === canonicalJson(t.sessionStop ?? null))
				continue;
			t.sessionStop = stop;
			this.#save(t);
			changed.push(t.id);
		}
		return changed;
	}

	/**
	 * FOX-179: the running feature ticket's RED e2e job `job` waits in the
	 * queue while its session goes on (the ticket keeps its slot).
	 */
	deferRed(id: number, job: string, commit: string): Ticket {
		const t = this.#must(id);
		if (t.status !== "running")
			throw new TicketError(`${ticketRef(id)} is not running`);
		if (kindOf(t) !== "feature")
			throw new TicketError(
				`${ticketRef(id)} is a ${kindOf(t)} ticket: only a feature ticket's RED run goes on without its result`,
			);
		t.redTest = { job, commit, since: this.#now() };
		return this.#save(t);
	}

	/** FOX-179: the deferred RED job's result reached the session: forget it (false if it was not that job). */
	redSeen(id: number, job: string): boolean {
		const t = this.#must(id);
		if (t.redTest?.job !== job) return false;
		t.redTest = undefined;
		this.#save(t);
		return true;
	}

	/**
	 * FOX-161: test job `job` ended: the waiting ticket counts as running
	 * again (`due`), or, with `clear`, its session was woken and the flag
	 * goes. Another job's flag, or none, is left alone (false).
	 */
	testWaitOver(id: number, job: string, clear: boolean): boolean {
		const t = this.#must(id);
		const w = t.waitingTest;
		if (w?.job !== job) return false;
		if (clear) {
			t.waitingTest = undefined;
			if (w.red && t.redTest?.job === w.red) t.redTest = undefined;
		} else if (w.due) return false;
		else w.due = true;
		this.#save(t);
		return true;
	}

	/**
	 * The runner's running total of what the ticket's sessions cost (USD).
	 * Absolute, so a repeat is harmless; no event, it changes every turn.
	 * `changed`: whether it was news (a runner repeats them all on connect).
	 */
	setCost(
		id: number,
		usd: unknown,
		from: RunnerId,
		usage?: RunnerUsage,
	): { ticket: Ticket; changed: boolean } {
		const t = this.#must(id);
		if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0)
			throw new TicketError("cost needs usd (a number ≥ 0)");
		// Each runner sends the total of its own sessions (FOX-65): kept
		// apart and summed, so the other runner's share is never lost.
		// Its tokens (FOX-98) likewise; a runner that sent none keeps what
		// it had.
		const costs = { ...(t.costs ?? {}), [from]: usd };
		const sum = Object.values(costs).reduce<number>((a, b) => a + (b ?? 0), 0);
		const same =
			!usage || JSON.stringify(t.usage?.[from]) === JSON.stringify(usage);
		const sameCost = t.costUsd === sum && t.costs?.[from] === usd;
		if (sameCost && same) return { ticket: t, changed: false };
		t.costs = costs;
		t.costUsd = sum;
		if (usage) t.usage = { ...(t.usage ?? {}), [from]: usage };
		// Tokens alone (a runner's first report since FOX-98 for a ticket
		// that has not run since) are no update: updatedAt stays, so the
		// Usage tab's time filter does not take every old ticket in.
		return { ticket: this.#save(t, !sameCost), changed: true };
	}

	/**
	 * The owner's signed reassign (FOX-65) of a ready ticket to the runner
	 * its grant names, once that runner checked the signature: checked like
	 * a move to ready (ticket, spec, notes) and against `reassignBlock`
	 * (`runner`: the runners as the hub sees them now). The grant is
	 * stored, ranOn moves, the handover says where the code is taken from.
	 */
	reassign(
		id: number,
		grant: unknown,
		runner: Parameters<typeof reassignBlock>[2],
	): Ticket {
		const t = this.#must(id);
		const to = this.reassignTarget(id, grant);
		const why = reassignBlock(t, to, runner);
		if (why) throw new TicketError(why);
		const from = t.ranOn as RunnerId;
		// Moved, not approved anew: it keeps its place in the queue.
		const approvedAt = t.approvedAt;
		this.#authorizeGrant(t, grant as TicketAuthorization);
		t.approvedAt = approvedAt ?? t.approvedAt;
		// A cost reported before per-runner totals existed is the old runner's.
		if (!t.costs && t.costUsd !== undefined) t.costs = { [from]: t.costUsd };
		t.handover = {
			from,
			to,
			at: this.#now(),
			...(t.delivery && {
				head: t.delivery.head,
				branch: t.delivery.branch,
			}),
			sessions: [...t.sessions],
		};
		t.ranOn = to;
		t.agent = undefined;
		this.#event(
			id,
			"user",
			"reassign",
			reassignText(t.handover, (r) => runner(r).name ?? r),
		);
		return this.#save(t);
	}

	/** The runner a reassign grant for ticket `id` names, after its shape checks. */
	reassignTarget(id: number, grant: unknown): RunnerId {
		if (grant === undefined || grant === null)
			throw new TicketError(
				"Reassign needs a grant signed by the owner (none given)",
			);
		if (!isAuthorization(grant))
			throw new TicketError("Not a reassign grant (wrong signed format)");
		if (grant.body.ticket !== id)
			throw new TicketError(otherTicketText(grant.body.ticket));
		if (!grant.body.runner)
			throw new TicketError(
				"The reassign grant does not name the runner to move to",
			);
		return grant.body.runner;
	}

	/**
	 * A runner's own word on a ticket it did not start (FOX-65: started on
	 * the wrong runner): a progress note by "runner", no status change.
	 */
	runnerNote(id: number, text: unknown): Ticket {
		const t = this.#must(id);
		if (typeof text !== "string" || !text.trim())
			throw new TicketError("note needs text");
		this.#event(id, "runner", "progress", text.slice(0, 2000));
		return this.#save(t);
	}

	/**
	 * FOX-109: a planner's or ticket session's `ticket list`: the tickets of
	 * `args.repo` (a listed name, or "all"), else of ticket `own`'s repo; of
	 * any of `args.status`; whose title or story holds `args.query` in any case.
	 */
	sessionList(args: Record<string, unknown>, own?: number): TicketSummary[] {
		const repo = this.#repoArg("ticket list", args.repo, own);
		const status = args.status ?? [];
		if (
			!Array.isArray(status) ||
			!status.every((s) => TICKET_STATUSES.includes(s))
		)
			throw new TicketError(`--status is one of ${TICKET_STATUSES.join(", ")}`);
		const query = queryArg(args.query);
		return this.list()
			.filter(
				(t) =>
					(repo === "all" || t.repo === repo) &&
					(!status.length || status.includes(t.status)) &&
					(!query || holdsText(t, query) || matchesCommit(t, query)),
			)
			.map(ticketSummary);
	}

	/** What the page's ticket list shows. */
	rows(): TicketRow[] {
		return this.list().map(ticketRow);
	}

	/** The page's ticket search: title, story or commit, in any case. */
	search(q: unknown): TicketMatches {
		const query = queryArg(q).trim();
		if (!query) return { ids: [], commit: [] };
		const all = this.list();
		const commit = all.filter((t) => matchesCommit(t, query));
		const text = all.filter((t) => holdsText(t, query));
		return {
			ids: [...new Set([...commit, ...text])].map((t) => t.id),
			commit: commit.map((t) => t.id),
		};
	}

	/** Every ticket's followups, for the Follow-ups page. */
	followupItems(): FollowupView[] {
		return followupViews(this.list());
	}

	usage(): TicketUsage[] {
		return this.list().map(
			({ id, title, status, weight, costUsd, usage, updatedAt }) => ({
				id,
				title,
				status,
				weight,
				costUsd,
				usage,
				updatedAt,
			}),
		);
	}

	/** The repo a list is of: the one named (or "all"), else ticket `own`'s. */
	#repoArg(op: string, given: unknown, own?: number): string {
		const repo =
			given ?? (own === undefined ? undefined : this.#must(own).repo);
		if (typeof repo !== "string" || !repo)
			throw new TicketError(`${op} needs a repo (--repo R or all)`);
		// A mistyped repo says so instead of listing nothing.
		if (given !== undefined && repo !== "all") this.#listed(repo);
		return repo;
	}

	/**
	 * What a session bound to the ticket reports through the runner. `args`
	 * comes from the session (via its CLI); checked here.
	 */
	sessionOp(
		id: number,
		session: string,
		op: string,
		args: Record<string, unknown>,
	): unknown {
		const t = this.#must(id);
		const by = `session:${session}` as const;
		if (op === "show") {
			// FOX-109: `ticket show N` of any ticket asks for its newest events only.
			const recent = args.recent;
			const events = this.events(id);
			return {
				ticket: t,
				events:
					Number.isSafeInteger(recent) && (recent as number) > 0
						? events.slice(-(recent as number))
						: events,
				dependencies: this.dependenciesOf(t),
				refs: this.refs(id)?.map(({ text, ...r }) => r),
			};
		}
		if (op === "ref") {
			const refs = this.refs(id) ?? [];
			const ref = refs.find((r) => r.id === args.ref);
			if (!ref)
				throw new TicketError(
					`${ticketRef(id)} does not name ref ${String(args.ref)} (it names ${refs.map((r) => r.id).join(", ") || "none"}); only the ones it names can be read`,
				);
			return ref;
		}
		// A manual step may be added to a done ticket too (FOX-75).
		if (op === "manual") return this.addManualStep(id, args, by);
		if (t.status === "done" || t.status === "cancelled")
			throw new TicketError(`ticket ${ticketRef(id)} is ${t.status}`);
		if (!t.sessions.includes(session)) t.sessions.push(session);
		const text = (k: string, max = 20_000, need = true) =>
			argText(args, k, max, need, op);
		switch (op) {
			case "progress": {
				this.#event(id, by, "progress", text("text"));
				return this.#save(t);
			}
			case "blocker": {
				const b: Blocker = {
					at: this.#now(),
					by: session,
					where: text("where", 2000),
					tried: text("tried", 10_000, false),
					need: text("need", 10_000),
				};
				const images = blockerImagesIn(this.#uploaded(id, args));
				const comparisons = comparisonsIn(args, images?.length ?? 0);
				this.#block(
					t,
					{
						...b,
						...(comparisons && { comparisons }),
						...(args.resources !== undefined && {
							resources: resourcesIn(
								args.resources,
								(images?.length ?? 0) - comparisons,
							),
						}),
					},
					images,
				);
				this.#event(id, by, "blocker", `${b.where}: ${b.need}`);
				return this.#status(t, "blocked", by);
			}
			case "artifact": {
				if (args.remove === true) {
					const title = text("title", 200);
					const left = t.artifacts?.filter((a) => a.title !== title) ?? [];
					if (left.length === (t.artifacts ?? []).length)
						throw new TicketError(
							`${ticketRef(id)} has no artifact "${title}"`,
						);
					t.artifacts = left;
					this.#db
						.prepare(
							"DELETE FROM artifact_images WHERE ticket = ? AND title = ?",
						)
						.run(id, title);
					dropPictures(this.#db, id, title);
					this.#event(id, by, "artifact", `${title} taken off`);
					return this.#save(t);
				}
				const path = text("path", 1000);
				const command = text("command", 10_000, false);
				const images = blockerImagesIn(this.#uploaded(id, args)) ?? [];
				if (!images.length && !command)
					throw new TicketError(
						"an artifact needs a picture or how to run it (a command and a note)",
					);
				const a: Artifact = {
					title: text("title", 200),
					path,
					...(command && { run: { command, note: text("note", 10_000) } }),
					by: session,
					at: this.#now(),
				};
				const all = t.artifacts ?? [];
				const at = all.findIndex((x) => x.title === a.title);
				if (at < 0 && all.length >= MAX_ARTIFACTS)
					throw new TicketError(
						`${ticketRef(id)} already has ${MAX_ARTIFACTS} artifacts (the limit)`,
					);
				t.artifacts = at < 0 ? [...all, a] : all.with(at, a);
				this.#db
					.prepare(
						"INSERT OR REPLACE INTO artifact_images (ticket, title, images) VALUES (?, ?, ?)",
					)
					.run(id, a.title, savePictures(this.#db, id, a.title, images));
				this.#event(
					id,
					by,
					"artifact",
					`${a.title} (${path}) ${at < 0 ? "recorded" : "replaced"}`,
				);
				return this.#save(t);
			}
			case "decision": {
				const reversible = args.reversible !== false;
				const d: Decision = {
					id: `D${t.decisions.length + 1}`,
					at: this.#now(),
					by: session,
					what: text("what", 2000),
					why: text("why", 10_000),
					reversible,
					review: "pending",
				};
				const options = text("options", 10_000, false);
				if (options) d.options = options;
				t.decisions.push(d);
				this.#event(
					id,
					by,
					"decision",
					`${d.id}${reversible ? "" : " (irreversible)"}: ${d.what}`,
				);
				if (!reversible) {
					this.#block(t, {
						at: d.at,
						by: session,
						where: `decision ${d.id}`,
						tried: d.options ?? "",
						need: `Decide: ${d.what}`,
					});
					return this.#status(t, "blocked", by);
				}
				return this.#save(t);
			}
			case "followup": {
				const kind = args.kind === undefined ? "existing" : args.kind;
				if (!isFollowupKind(kind))
					throw new TicketError("followup kind is existing or unfinished");
				if (!isFollowupSeverity(args.severity))
					throw new TicketError(SEVERITY_ERROR);
				if (t.followups.length >= MAX_FOLLOWUPS)
					throw new TicketError(
						`ticket ${ticketRef(id)} already has ${MAX_FOLLOWUPS} followups`,
					);
				const f: Followup = {
					id: `F${t.followups.length + 1}`,
					title: text("title", 200),
					note: text("note", 10_000),
					kind,
					severity: args.severity,
					effect: text("effect", 2000),
					by: session,
					createdAt: this.#now(),
				};
				t.followups.push(f);
				this.#event(
					id,
					by,
					"followup",
					`${f.id} (${kind}, ${f.severity}): ${f.title}`,
				);
				return this.#save(t);
			}
			case "ac": {
				// FOX-104: the runner lets only a ticket's own session send it.
				if (!reviewChecked(t))
					throw new TicketError(
						`ticket ac is for refactor, docs and art tickets; ${ticketRef(id)} is a ${kindOf(t)} ticket, whose criteria are proven by their e2e tests`,
					);
				if (t.status !== "running")
					throw new TicketError(
						`ticket ${ticketRef(id)} is ${t.status}; criteria are checked while it runs`,
					);
				const c = t.acceptance.find((x) => x.id === args.id);
				if (!c)
					throw new TicketError(
						`no criterion ${String(args.id)} on ${ticketRef(id)} (it has ${t.acceptance.map((x) => x.id).join(", ")})`,
					);
				if (args.checked === true) {
					c.checked = {
						note: text("note", 10_000),
						by: session,
						at: this.#now(),
					};
					this.#event(
						id,
						by,
						"ac",
						`${c.id} review-checked: ${c.checked.note}`,
					);
				} else if (args.checked === false) {
					c.checked = undefined;
					this.#event(id, by, "ac", `${c.id} unchecked`);
				} else throw new TicketError("ac needs checked true or false");
				return this.#save(t);
			}
			case "status": {
				const to = args.status as TicketStatus;
				if (!SESSION_STATUSES.includes(to))
					throw new TicketError(
						`a session may set status ${SESSION_STATUSES.join(" or ")}`,
					);
				if (to === "running") t.blocker = undefined;
				if (to === "review") {
					// FOX-104: a refactor, docs or art ticket's criteria are proven by
					// its session's review checks, every one before the hand-in.
					const missing = reviewChecked(t) ? uncheckedCriteria(t) : [];
					if (missing.length)
						throw new TicketError(notCheckedText(kindOf(t), missing));
					const noArtifact = artifactMissing(t);
					if (noArtifact) throw new TicketError(noArtifact);
					// The runner checked the branch and filled in its head (it
					// requires one from managers; absent → nothing to merge).
					const branch = text("branch", 200, false);
					const head = text("head", 64, false);
					if (branch && !isCommit(head))
						throw new TicketError("review needs the branch's head commit");
					// Without a branch nothing is squashed, so nothing needs a title.
					const noSubject = branch && subjectProblem(args.subject);
					if (noSubject) throw new TicketError(noSubject);
					// Another hand-in is another commit: the old one stays in
					// `squashes`, with the head it holds.
					if (t.delivery?.head !== head) t.commit = undefined;
					t.delivery = branch
						? {
								branch,
								head,
								at: this.#now(),
								subject: String(args.subject).trim(),
							}
						: undefined;
					t.mergeCheck = undefined;
				}
				return this.#status(t, to, by, text("note", 2000, false) || undefined);
			}
			case "test": {
				const kind = args.kind;
				if (!isTestKind(kind))
					throw new TicketError("test kind is unit or e2e");
				const files = args.files;
				if (files !== undefined && (kind !== "e2e" || !isTestFiles(files)))
					throw new TicketError(
						`test files: an e2e run's list of 1–${MAX_TEST_FILES} paths`,
					);
				const cloud = cloudOf(args.cloud);
				const run: TestRun = {
					at: this.#now(),
					by: session,
					pass: count(args.pass),
					fail: count(args.fail),
					ok: args.ok === true,
					...(files && { files }),
					...(args.timedOut === true && { timedOut: true as const }),
					...(args.timedOut === true &&
						Array.isArray(args.unfinished) && {
							unfinished: args.unfinished.map((f) => String(f).slice(0, 500)),
						}),
					...(cloud && { cloud }),
				};
				t.tests[kind] = run;
				if (
					kind === "e2e" &&
					args.criteria &&
					typeof args.criteria === "object"
				)
					for (const c of t.acceptance) {
						const r = (args.criteria as Record<string, unknown>)[c.id];
						if (r === "passing" || r === "failing") c.e2e = r;
					}
				this.#event(
					id,
					by,
					"test",
					`${kind}${run.files ? ` (--file: ${run.files.length})` : ""}${cloud ? " in the Claude cloud" : ""}: ${run.pass} pass, ${run.fail} fail${testRunNote(run)}`,
				);
				return this.#save(t);
			}
			default:
				throw new TicketError(`unknown ticket op ${op}`);
		}
	}

	/** The text of a status event is `from → to[: note]` (scheduled() reads it). */
	#status(t: Ticket, to: TicketStatus, by: Actor, note?: string): Ticket {
		const from = t.status;
		t.status = to;
		// FOX-104: work the owner sends back (退回重做, 推翻) is review-checked
		// again before its next hand-in; a runner's conflict return is not.
		if (from === "review" && to === "ready" && by === "user")
			for (const c of t.acceptance) c.checked = undefined;
		// A merge check is of one hand-in waiting for 驗收 (#34).
		if (to !== "review") t.mergeCheck = undefined;
		// FOX-161: a test wait is the running session's (FOX-179: so is a
		// deferred RED job).
		t.waitingTest = undefined;
		t.redTest = undefined;
		// A refused session's stop and its blocker come in either order.
		if (to !== "blocked") t.sessionStop = undefined;
		if (to !== "blocked") t.refusedText = undefined;
		// Unblocked to ready, it stays until the next start: the manager's
		// brief shows it (labelled as hub-provided).
		if (
			to !== "blocked" &&
			to !== "ready" &&
			from === "blocked" &&
			by === "user"
		)
			t.blocker = undefined;
		// FOX-340: nobody picks from a finished ticket's candidates any more.
		if (to === "done" || to === "cancelled") {
			this.#dropBlockerImages(t.id);
			this.#uploads.delete(t.id);
			if (t.blocker) t.blocker.images = undefined;
		}
		this.#event(
			t.id,
			by,
			"status",
			`${from} → ${to}${note ? `: ${note}` : ""}`,
		);
		const saved = this.#save(t);
		if (to === "done") this.onDone(saved);
		return saved;
	}

	#listed(repo: string) {
		const why = offListRepo(repo, this.#repos);
		if (why) throw new TicketError(why);
	}

	#must(id: number): Ticket {
		const t = this.get(id);
		if (!t) throw new TicketError(`no ticket ${ticketRef(id)}`);
		return t;
	}

	/**
	 * Writes the doc, never the images (only create and edit change them:
	 * `#saveImages`; a blocker's: `#block`) nor the booking's baseline, which is worked out anew.
	 */
	#save(t: Ticket, touch = true): Ticket {
		if (touch) t.updatedAt = this.#now();
		this.#db
			.prepare("UPDATE tickets SET doc = ? WHERE id = ?")
			.run(
				JSON.stringify({ ...withoutImages(t), bookingBaseline: undefined }),
				t.id,
			);
		return withBaseline(t, this.#history());
	}

	/**
	 * One part of an image of the blocker or artifact ticket `id` is about to
	 * report (FOX-312): a PackedImage's JSON, in as many frames as it takes
	 * (FOX-340). The images are kept in memory until the report names their
	 * `upload`; a new upload drops the ticket's last one.
	 */
	addBlockerImage(id: number, args: Record<string, unknown>) {
		const { upload, part, last } = args;
		if (typeof upload !== "string" || !upload || typeof part !== "string")
			throw new TicketError("blocker.image needs an upload id and a part");
		const was = this.#uploads.get(id);
		if (was?.upload !== upload) this.#must(id);
		const { images, text: before } =
			was?.upload === upload ? was : { images: [], text: "" };
		const text = before + part;
		if (text.length > PACKED_MAX) throw new TicketError("image too large");
		if (last !== true) {
			this.#uploads.set(id, { upload, images, text });
			return;
		}
		const checked = blockerImagesIn({ images: [unpacked(text)] });
		const next = [...images, ...(checked ?? [])];
		const problem = imageCountProblem(next.length, 0, "blocker");
		if (problem) throw new TicketError(problem);
		this.#uploads.set(id, { upload, images: next, text: "" });
	}

	/** A blocker's or an artifact's args with the pictures sent before it in place of their `upload`. */
	#uploaded(id: number, args: Record<string, unknown>) {
		const ref = args.images as { upload?: unknown; count?: unknown } | null;
		if (typeof ref?.upload !== "string") return args;
		const got = this.#uploads.get(id);
		// E.g. the hub restarted in between.
		if (got?.upload !== ref.upload || got.images.length !== ref.count)
			throw new TicketError(
				"the images did not all arrive; run the command again",
			);
		this.#uploads.delete(id);
		return { ...args, images: got.images };
	}

	/** Sets the blocker, its pictures (FOX-176) in place of the last one's; the caller saves. */
	#block(t: Ticket, b: Blocker, images: BlockerImage[] = []) {
		t.blocker = b;
		this.#dropBlockerImages(t.id);
		if (images.length)
			this.#db
				.prepare("INSERT INTO blocker_images (ticket, images) VALUES (?, ?)")
				.run(t.id, savePictures(this.#db, t.id, "", images));
	}

	#dropBlockerImages(id: number) {
		this.#db.prepare("DELETE FROM blocker_images WHERE ticket = ?").run(id);
		dropPictures(this.#db, id, "");
	}

	/** FOX-97: the images column ([] → NULL). */
	#saveImages(id: number, images: ImageAttachment[]) {
		this.#db
			.prepare("UPDATE tickets SET images = ? WHERE id = ?")
			.run(images.length ? JSON.stringify(images) : null, id);
	}

	#event(ticket: number, by: Actor, kind: TicketEvent["kind"], text: string) {
		const e: TicketEvent = { at: this.#now(), by, kind, text };
		this.#db
			.prepare("INSERT INTO events (ticket, doc) VALUES (?, ?)")
			.run(ticket, JSON.stringify(e));
	}
}

const SPEC_KEYS: (keyof TicketSpec)[] = [
	"title",
	"repo",
	"story",
	"acceptance",
	"weight",
	"kind",
];

/** What a draft update may set: the spec and its images (FOX-97). */
const UPDATE_KEYS = [...SPEC_KEYS, "images"] as const;

/** shared specHash(), synchronously (node:crypto gives the same bytes). */
export function hashSpec(t: Parameters<typeof specOf>[0]): string {
	return sha256(specOf(t));
}

function sha256(value: unknown): string {
	return createHash("sha256").update(canonicalJson(value)).digest("base64url");
}

/** A refused ticket operation; its message is safe to show. */
export class TicketError extends Error {
	/** Tickets the refused call still wrote to (events): browsers need a hint. */
	constructor(
		message: string,
		readonly touched: number[] = [],
	) {
		super(message);
	}
}

const SEVERITY_ERROR = "followup severity is severe or later";

/** What `ticket followup list` prints of a followup. */
export interface FollowupRow
	extends Pick<
		Followup,
		"title" | "note" | "kind" | "severity" | "effect" | "gradeReason"
	> {
	ref: string;
	status: FollowupStatus;
	/** Every ticket that met it (FOX-7), its own first. */
	tickets: string[];
	convertedTo?: string;
	into?: string;
	reason?: string;
	seen?: { ticket: string; note: string }[];
	/** Its texts are cut; `ticket show N` of its ticket has them whole. */
	truncated?: true;
}

function followupRow({ ref, f, status, tickets }: FollowupView): FollowupRow {
	return {
		ref,
		title: f.title,
		note: f.note,
		kind: f.kind,
		severity: f.severity,
		effect: f.effect,
		gradeReason: f.gradeReason,
		status,
		tickets: tickets.map(ticketRef),
		...(f.convertedTo && { convertedTo: ticketRef(f.convertedTo) }),
		into: f.closed?.into,
		reason: f.closed?.reason,
		seen: f.seen?.map((s) => ({ ticket: ticketRef(s.ticket), note: s.note })),
	};
}

/** How much of each text a list too big for one frame keeps, tried in turn. */
const CUT_TEXTS = [300, 100, 30];

/** The rows, their texts cut as far as it takes to fit one answer. */
function fitRows(rows: FollowupRow[]): FollowupRow[] {
	let fit = rows;
	for (const max of CUT_TEXTS) {
		if (Buffer.byteLength(JSON.stringify(fit)) <= SHOW_BUDGET) break;
		fit = rows.map(({ seen, ...r }) => ({
			...r,
			note: r.note.slice(0, max),
			effect: r.effect?.slice(0, max),
			gradeReason: r.gradeReason?.slice(0, max),
			reason: r.reason?.slice(0, max),
			truncated: true,
		}));
	}
	return fit;
}

/** A session that meets the problem again records it on this one. */
const canMeet = (v: FollowupView): boolean =>
	v.status !== "fixed" && v.status !== "merged";

/** Why a followup that is not open (or not to be met) cannot take this. */
const notOpen = ({ ref, f, status }: FollowupView, then: string): string =>
	`followup ${ref} is ${
		status === "merged"
			? `merged into ${f.closed?.into}`
			: status === "converted" && f.convertedTo
				? `already ticket ${ticketRef(f.convertedTo)}`
				: status
	}: ${then}`;

/** Throws when a planner (other than `session`) is planning it now. */
function refusePlanned(v: FollowupView, session?: string) {
	const planner = plannedIn(v);
	if (planner && planner !== session)
		throw new TicketError(`followup ${v.ref} is being planned in ${planner}`);
}

/** Whether `query` (lower case) is in the ticket's title or story. */
const holdsText = (t: Ticket, query: string): boolean =>
	t.title.toLowerCase().includes(query) ||
	t.story.toLowerCase().includes(query);

/** A list's `--query`, lower case ("" = none). */
function queryArg(q: unknown): string {
	if (q !== undefined && typeof q !== "string")
		throw new TicketError("--query needs text");
	return (q ?? "").toLowerCase();
}

/** A stored doc; tickets from before priorities read as medium. */
function read(doc: unknown): Ticket {
	const t = JSON.parse(String(doc)) as Ticket;
	t.priority = priorityOf(t);
	t.kind = kindOf(t);
	t.dependsOn = dependsOf(t);
	t.followups = followupsOf(t);
	t.manualSteps = manualStepsOf(t);
	return t;
}

/** The optional `goals` (G1…), `refs` (R1…) or `followups` (FOX-7/F2) of a draft: absent → undefined. */
function idsIn(
	body: unknown,
	key: "goals" | "refs" | "followups",
): string[] | undefined {
	const ids = ((body ?? {}) as Record<string, unknown>)[key];
	if (ids === undefined) return undefined;
	if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string"))
		throw new TicketError(`${key} must be a list of ids`);
	return [...new Set<string>(ids)];
}

/** The optional `dependsOn` of a body: absent → undefined, bad → error. */
function dependsIn(body: unknown): number[] | undefined {
	const v =
		typeof body === "object" && body !== null
			? (body as Record<string, unknown>).dependsOn
			: undefined;
	if (v === undefined || v === null) return undefined;
	const d = parseDependsOn(v);
	if (typeof d === "string") throw new TicketError(d);
	return d;
}

/** Sets what `history` books for `t` as it is now (FOX-196). */
function withBaseline(t: Ticket, history: readonly BookingHistory[]): Ticket {
	const b = bookingBaseline(history, t.weight, t.acceptance.length);
	if (b) t.bookingBaseline = b;
	else delete t.bookingBaseline;
	return t;
}

const BAD_BOOKING = `a booking must be more than $0 and at most $${USD_MAX}`;

/** The `booking` and `bookingReason` of a planner's draft body: absent → undefined, bad → error. */
function bookingIn(body: unknown): Booking | undefined {
	const o = (body ?? {}) as Record<string, unknown>;
	if (o.booking === undefined) {
		if (o.bookingReason !== undefined)
			throw new TicketError("a booking reason needs a booking");
		return undefined;
	}
	if (!isUsd(o.booking)) throw new TicketError(BAD_BOOKING);
	return {
		usd: o.booking,
		by: "planner",
		reason: argText(o, "bookingReason", BOOKING_REASON_MAX, true, "booking"),
	};
}

/** The optional `priority` of a create/edit body: absent → undefined, bad → error. */
function priorityIn(body: unknown): Priority | undefined {
	const v =
		typeof body === "object" && body !== null
			? (body as Record<string, unknown>).priority
			: undefined;
	if (v === undefined || v === null) return undefined;
	if (!isPriority(v))
		throw new TicketError("priority must be low, medium or high");
	return v;
}

/** The `kind` a create/edit body gives, as given (parseSpec checks it). */
function kindIn(body: unknown): unknown {
	return typeof body === "object" && body !== null
		? (body as Record<string, unknown>).kind
		: undefined;
}

function checked(spec: unknown): TicketSpec {
	const s = parseSpec(spec);
	if (typeof s === "string") throw new TicketError(s);
	return s;
}

function isAttachment(v: unknown): v is ImageAttachment {
	const i = v as ImageAttachment | null;
	return typeof i?.mediaType === "string" && typeof i.data === "string";
}

/**
 * The optional `images` of a body (FOX-97): absent → undefined; else a list
 * of {mediaType, data} within the ticket's (a message's) cap (imageProblem's reason).
 */
function imagesIn(
	body: unknown,
	per: "ticket" | "message" = "ticket",
): ImageAttachment[] | undefined {
	const v = (body as { images?: unknown } | null)?.images;
	if (v === undefined) return undefined;
	if (!Array.isArray(v) || !v.every(isAttachment))
		throw new TicketError("images must be a list of {mediaType, data}");
	const images = plainImages(v);
	const problem = imageProblem(images, per);
	if (problem) throw new TicketError(problem);
	return images;
}

/** Longest PackedImage text: the biggest animation as base64, and room for its cells. */
const PACKED_MAX = (ANIMATION_MAX_BYTES * 4) / 3 + 500_000;

/** The image a runner sent as `text`, not checked yet. */
function unpacked(text: string): unknown {
	try {
		return unpackImage(JSON.parse(text) as PackedImage);
	} catch {
		throw new TicketError("blocker.image is no packed image");
	}
}

/** A blocker's or an artifact's optional `images`: like a ticket's, but one may be an animation (FOX-293) or a motion. */
function blockerImagesIn(
	args: Record<string, unknown>,
): BlockerImage[] | undefined {
	const v = args.images;
	if (v === undefined) return undefined;
	const isAnimation = (i: unknown): i is Animation =>
		Array.isArray((i as Animation | null)?.cells) &&
		(i as Animation).cells.every(isAttachment);
	const isMotion = (i: unknown): i is MotionImage => {
		const { motion, pictures } = (i ?? {}) as Partial<MotionImage>;
		return (
			isAttachment(motion) &&
			typeof pictures === "object" &&
			pictures !== null &&
			Object.values(pictures).every(isAttachment)
		);
	};
	if (
		!Array.isArray(v) ||
		!v.every((i) => isAttachment(i) || isAnimation(i) || isMotion(i))
	)
		throw new TicketError(
			"images must be a list of {mediaType, data}, {cells: [{mediaType, data, ms}]} or {motion: {mediaType, data}, pictures: {name: {mediaType, data}}}",
		);
	const images = v.map((i: BlockerImage) =>
		mapPictures(i, ({ mediaType, data }) => ({ mediaType, data })),
	);
	const problem = blockerImagesProblem(images);
	if (problem) throw new TicketError(problem);
	return images;
}

/** How many of a blocker's images, the last ones, are to compare with only (FOX-218). */
function comparisonsIn(args: Record<string, unknown>, images: number): number {
	const n = args.comparisons ?? 0;
	if (!Number.isInteger(n) || Number(n) < 0 || Number(n) > images)
		throw new TicketError("comparisons must be a number of the images");
	return Number(n);
}

/** Which resource each of a blocker's candidates is of, in their order (FOX-292). */
function resourcesIn(
	v: unknown,
	candidates: number,
): NonNullable<Blocker["resources"]> {
	const list = (Array.isArray(v) ? v : []).map((r) => ({
		name: typeof r?.name === "string" ? r.name.trim() : "",
		images: r?.images,
	}));
	if (
		!list.length ||
		list.some((r) => !r.name || !Number.isInteger(r.images) || r.images < 1) ||
		new Set(list.map((r) => r.name)).size < list.length ||
		list.reduce((n, r) => n + r.images, 0) !== candidates
	)
		throw new TicketError(
			"resources: each needs a name of its own and its images right after it, and every image to pick from belongs to one",
		);
	return list;
}

function criteria(texts: string[]): Criterion[] {
	return texts.map((text, i) => ({ id: `AC${i + 1}`, text, e2e: "pending" }));
}

/** A trimmed string argument `k` (≤ max chars); "" when optional and absent. */
function argText(
	args: Record<string, unknown>,
	k: string,
	max: number,
	need = true,
	op = "this",
): string {
	const v = args[k];
	if (typeof v === "string" && v.trim() && v.length <= max) return v.trim();
	if (!need && (v === undefined || v === "")) return "";
	throw new TicketError(`${op} needs ${k} (≤${max} chars)`);
}

function count(v: unknown): number {
	return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0;
}
