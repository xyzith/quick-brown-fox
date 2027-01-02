/**
 * Tickets: what to build, how it is verified, and what happened while
 * building it. The hub stores them (SQLite on its host); sessions bound to a
 * ticket report through the runner. Plain data, no I/O: shared by hub,
 * runner and the web UI.
 */

import type { Artifact } from "./artifacts.ts";
import type { StartGrant } from "./authorization.ts";
import type { Booking, BookingBaseline } from "./booking.ts";
import type { ConceptLink } from "./concepts.ts";
import type { DailyCloudRun } from "./daily.ts";
import type { SessionStop } from "./error-stop.ts";
import type { BlockerImage, ImageAttachment, PictureLink } from "./images.ts";
import type { RunnerId } from "./runner-id.ts";
import { TAP_DIRECTIVE, tapUnsummed } from "./tap.ts";
import type { RunnerUsage } from "./usage.ts";

export type TicketStatus =
	| "draft" // being written; only state the spec can be edited in
	| "ready" // approved by the user, waiting to start
	| "running" // a manager works on it
	| "blocked" // needs the user (see blocker)
	| "review" // claims done; the user checks the diff
	| "done"
	| "cancelled";

/** light = an ordinary change; heavy = risky or wide (protocol or schema, security or auth, deployment, many files). Sets the review effort (#45). */
export type Weight = "light" | "heavy";

/** Queue order among ready tickets; not part of the spec (not signed). */
export type Priority = "low" | "medium" | "high";

export const PRIORITIES: readonly Priority[] = ["low", "medium", "high"];

/** high first: the scheduler sorts by this, then by approval time. */
export const PRIORITY_RANK: Record<Priority, number> = {
	high: 0,
	medium: 1,
	low: 2,
};

export const isPriority = (v: unknown): v is Priority =>
	PRIORITIES.includes(v as Priority);

/** A ticket's priority; tickets stored before priorities existed are medium. */
export const priorityOf = (t: { priority?: unknown }): Priority =>
	isPriority(t.priority) ? t.priority : "medium";

/**
 * What kind of work a ticket is (FOX-104): it picks the ticket session's
 * development flow. Part of the spec; tickets stored before kinds are
 * feature (`kindOf`).
 */
export type TicketKind = "feature" | "bug" | "refactor" | "docs" | "art";

export const TICKET_KINDS: readonly TicketKind[] = [
	"feature",
	"bug",
	"refactor",
	"docs",
	"art",
];

export const isTicketKind = (v: unknown): v is TicketKind =>
	TICKET_KINDS.includes(v as TicketKind);

/** A ticket's kind; tickets stored before kinds existed are feature. */
export const kindOf = (t: { kind?: unknown }): TicketKind =>
	isTicketKind(t.kind) ? t.kind : "feature";

/** How the owner reads a kind: the Tickets tab. */
export const KIND_LABEL: Record<TicketKind, string> = {
	feature: "Feature",
	bug: "Bug",
	refactor: "Refactor",
	docs: "Docs",
	art: "Art",
};

/** Why a kind was refused (planner CLI, API, hub). */
export const KIND_ERROR = `kind must be one of ${TICKET_KINDS.join(", ")}`;

/**
 * Kinds whose criteria are not proven by e2e tests but checked one by one
 * by the ticket's own session (`ticket ac`, FOX-104); their hand-in needs
 * every criterion checked.
 */
export const reviewChecked = (t: { kind?: unknown }): boolean => {
	const k = kindOf(t);
	return k === "refactor" || k === "docs" || k === "art";
};

/** The ids of `t`'s criteria its session has not review-checked yet. */
export const uncheckedCriteria = (t: Pick<Ticket, "acceptance">): string[] =>
	t.acceptance.filter((c) => !c.checked).map((c) => c.id);

/** Why a refactor, docs or art ticket's hand-in was refused (hub and runner alike). */
export const notCheckedText = (kind: TicketKind, missing: string[]): string =>
	`not handed in: every criterion of ${kind === "art" ? "an" : "a"} ${kind} ticket must be review-checked first; not yet: ${missing.join(", ")} (check each with ticket ac <id> --checked --note N)`;

export interface Criterion {
	/** AC1, AC2, … E2E test names carry it with the ticket: `[FOX-7 AC1]`. */
	id: string;
	/** Given / When / Then. */
	text: string;
	e2e: "pending" | "failing" | "passing";
	/**
	 * Review-checked by the ticket's own session (`ticket ac ACn --checked
	 * --note N`, `reviewChecked` kinds only, FOX-104): how it was
	 * confirmed. Absent = not checked.
	 */
	checked?: { note: string; by: string; at: string };
}

export interface Blocker {
	at: string;
	/** Session that reported it. */
	by: string;
	/** File, test or step it is stuck on. */
	where: string;
	tried: string;
	/** What the user has to give or decide. */
	need: string;
	/**
	 * Pictures to pick from, already made small (FOX-176), numbered from 1 in
	 * this order; an animation is one of them (FOX-293). Kept like a ticket's images: only `TicketStore.get` and the
	 * detail API carry them, each picture as its address (FOX-340).
	 */
	images?: BlockerImage<PictureLink>[];
	/** The last this many of `images` are shown to compare with only, not to pick (FOX-218). */
	comparisons?: number;
	/**
	 * What the candidates (`images` less the comparisons) are of, when the
	 * session said (FOX-292): the first `images` of them are of the first
	 * resource, and so on, all of them covered.
	 */
	resources?: { name: string; images: number }[];
}

/**
 * The images the owner sent with one answer to a blocker (FOX-218): part of
 * the spec from then on, so no session loses them. The hub keeps the pictures
 * in their own table; everything that carries a ticket has only this.
 */
export interface AnswerImages {
	/** The answered blocker's `at` and `where`. */
	at: string;
	where: string;
	/** `imagesHash` of the pictures: what the grant signs. */
	hash: string;
}

/** The pictures themselves of one `AnswerImages`. */
export interface AnswerPictures extends Pick<AnswerImages, "at" | "where"> {
	images: ImageAttachment[];
}

export interface Decision {
	id: string;
	at: string;
	by: string;
	what: string;
	options?: string;
	why: string;
	/** false = hard to undo or changes scope; the session also blocks on it. */
	reversible: boolean;
	review: "pending" | "accepted" | "overruled";
	note?: string;
}

/** existing = a problem that was already there; unfinished = a part left undone. */
export type FollowupKind = "existing" | "unfinished";

export const FOLLOWUP_KINDS: readonly FollowupKind[] = [
	"existing",
	"unfinished",
];

export const isFollowupKind = (v: unknown): v is FollowupKind =>
	FOLLOWUP_KINDS.includes(v as FollowupKind);

/**
 * severe = harms data, permissions, signing or quota, leaves the ticket flow
 * stuck, or gives a wrong result in ordinary use; later = everything else.
 */
export type FollowupSeverity = "severe" | "later";

export const FOLLOWUP_SEVERITIES: readonly FollowupSeverity[] = [
	"severe",
	"later",
];

export const isFollowupSeverity = (v: unknown): v is FollowupSeverity =>
	FOLLOWUP_SEVERITIES.includes(v as FollowupSeverity);

/** A later ticket session met the same problem. */
export interface FollowupSeen {
	ticket: number;
	/** The session. */
	by: string;
	at: string;
	/** What happened this time. */
	note: string;
}

/** Why a followup is not open though nobody made a ticket of it. */
export interface FollowupClosed {
	/** acceptable = known, and the owner decided not to fix it. */
	as: "fixed" | "acceptable" | "merged";
	/** merged: the followup that stands for it (FOX-7/F2). */
	into?: string;
	reason?: string;
	/** "user" or the triage session. */
	by: string;
	at: string;
}

/**
 * Something a ticket session found out of the ticket's scope and left for
 * the owner to turn into a ticket of its own (or not). Not part of the spec.
 */
export interface Followup {
	/** F1, F2, … in the order recorded. */
	id: string;
	title: string;
	note: string;
	kind: FollowupKind;
	/** Session that recorded it. */
	by: string;
	createdAt: string;
	/** The ticket it was turned into: the first draft its planner recorded. */
	convertedTo?: number;
	/**
	 * The planner session the owner started with 轉成草稿, until it records
	 * a draft (then convertedTo) or another planner replaces it.
	 */
	planning?: string;
	/**
	 * That planner was closed without a draft: 轉成草稿 works again, and its
	 * first draft still counts if it is resumed.
	 */
	planClosed?: boolean;
	/** Absent = from before followups were graded, or not graded yet. */
	severity?: FollowupSeverity;
	/** What happens because of it in ordinary use. */
	effect?: string;
	/** What a triage session said about its grade, e.g. which part decided it. */
	gradeReason?: string;
	seen?: FollowupSeen[];
	/** Marked fixed or acceptable, or merged into another; its text stays. */
	closed?: FollowupClosed;
}

/** Followup `fid` of a ticket, if it has one. */
export const followupOf = (
	t: { followups?: unknown },
	fid: string,
): Followup | undefined => followupsOf(t).find((f) => f.id === fid);

/** The planner session that created this ticket (its `created` event), if one did. */
export function plannerOf(events: TicketEvent[]): string | undefined {
	const by = events.find((e) => e.kind === "created")?.by;
	return by?.startsWith("session:") ? by.slice("session:".length) : undefined;
}

/** Not converted and no live planner on it: 轉成草稿 may start one. */
export const followupFree = (f: Followup): boolean =>
	f.convertedTo === undefined && (!f.planning || f.planClosed === true);

/** At most this many followups per ticket (each is in every list fetch). */
export const MAX_FOLLOWUPS = 50;

/** At most this many times one followup is recorded as met again. */
export const MAX_SEEN = 100;

/** A ticket's followups; a ticket from an older hub has none. */
export const followupsOf = (t: { followups?: unknown }): Followup[] =>
	Array.isArray(t.followups) ? t.followups : [];

/** before = the owner does it before 驗收; after = once it is deployed. */
export type ManualWhen = "before" | "after";

export const isManualWhen = (v: unknown): v is ManualWhen =>
	v === "before" || v === "after";

/** How the owner reads `when`: the hub's events and the Tickets tab. */
export const MANUAL_WHEN_LABEL: Record<ManualWhen, string> = {
	before: "Before accept",
	after: "After accept",
};

/**
 * Something outside the repo only the owner can do by hand (another
 * machine's config, a dashboard, sudo, data outside the repo), recorded by
 * the ticket session or the owner (FOX-75). Not part of the spec.
 */
export interface ManualStep {
	/** M1, M2, …: the highest number so far + 1 (a deleted id is not reused while a later one exists). */
	id: string;
	title: string;
	note: string;
	when: ManualWhen;
	/** "user" (the owner added it) or the session that recorded it. */
	by: string;
	createdAt: string;
	/** When the owner ticked it off; absent = not done. */
	doneAt?: string;
}

/** At most this many manual steps per ticket. */
export const MAX_MANUAL_STEPS = 20;

/** A ticket's manual steps; a ticket from an older hub has none. */
export const manualStepsOf = (t: { manualSteps?: unknown }): ManualStep[] =>
	Array.isArray(t.manualSteps) ? t.manualSteps : [];

/** Its manual steps for `when` the owner has not ticked off yet. */
export const manualPending = (
	t: { manualSteps?: unknown },
	when: ManualWhen,
): ManualStep[] => manualStepsOf(t).filter((s) => s.when === when && !s.doneAt);

/**
 * How many steps for after 驗收 a done ticket still has to tick; 0 for any
 * other status. While it is not 0 the page shows the ticket as Manual steps
 * instead of Done (FOX-199); its status stays done.
 */
export const manualLeft = (
	t: Pick<Ticket, "status"> & { manualSteps?: unknown },
): number => (t.status === "done" ? manualPending(t, "after").length : 0);

/** Counted by the runner from a real run of `.fox/test-<kind>`. */
export interface TestRun {
	at: string;
	by: string;
	pass: number;
	fail: number;
	/** Script exit code was 0. */
	ok: boolean;
	/**
	 * A partial e2e run (`ticket test e2e --file`, FOX-72): the files it ran,
	 * relative to the repo root. Absent = the whole list (every run before).
	 */
	files?: string[];
	/** Killed at the time limit (FOX-186): pass / fail count the tests that ran before it. */
	timedOut?: true;
	/** Of a timed out e2e run: its files that had not finished, when known. */
	unfinished?: string[];
	/** It ran in the Claude cloud (FOX-322). */
	cloud?: DailyCloudRun;
}

/** What a run's counts leave out: why the script did not end well, "" when it did. */
export function testRunNote(
	run: Pick<TestRun, "ok" | "timedOut" | "unfinished">,
): string {
	if (!run.timedOut) return run.ok ? "" : " (script failed)";
	const n = run.unfinished?.length;
	return n
		? ` (timed out, ${n} ${n === 1 ? "file" : "files"} not finished)`
		: " (timed out)";
}

/** At most this many files in a partial run's record (FOX-72). */
export const MAX_TEST_FILES = 100;

/** The suites `ticket test` runs. */
export type TestKind = "unit" | "e2e";
export const isTestKind = (v: unknown): v is TestKind =>
	v === "unit" || v === "e2e";

/** A partial e2e run's file list: 1–MAX_TEST_FILES non-empty paths. */
export const isTestFiles = (v: unknown): v is string[] =>
	Array.isArray(v) &&
	v.length > 0 &&
	v.length <= MAX_TEST_FILES &&
	v.every((f) => typeof f === "string" && f.length > 0 && f.length <= 500);

/** An Accept's squash commit and the handed-in commit it holds. */
export interface Squash {
	commit: string;
	head: string;
}

export interface Ticket {
	id: number;
	title: string;
	/**
	 * The repo's name on the repo list (FOX-59); a ticket off the list keeps
	 * the absolute path it was made with.
	 */
	repo: string;
	/**
	 * The absolute path a ticket stored before FOX-59 had, kept by the hub's
	 * migration so a grant signed over it can still be checked (not spec).
	 */
	legacyRepo?: string;
	/** User story and context. */
	story: string;
	acceptance: Criterion[];
	/** Spec (FOX-104); the hub always sets it (legacy rows read as feature). */
	kind?: TicketKind;
	/**
	 * Images that go with the spec (FOX-97): signed with it (`specHash`) and
	 * sent in a new ticket session's first message. The hub keeps them in
	 * their own column: `TicketStore.get` and `/admin/api/tickets/:id` carry
	 * them (always, [] for none); lists and runner frames do not (absent).
	 */
	images?: ImageAttachment[];
	/** Images the owner sent with answers, oldest first (FOX-218); signed too. */
	answerImages?: AnswerImages[];
	status: TicketStatus;
	weight: Weight;
	/** Not part of the spec: changes in any status, never re-signed. */
	priority: Priority;
	/** The booking the planner or the owner set (FOX-196); not spec either. */
	booking?: Booking;
	/** What history books for it: worked out by the hub on every read, never stored. */
	bookingBaseline?: BookingBaseline;
	/**
	 * Prerequisite tickets (ids): this one starts only once every one of
	 * them is done. Not part of the spec either. The hub always sets it
	 * (legacy rows read as []); read it with dependsOf().
	 */
	dependsOn?: number[];
	/**
	 * The concept it was planned from (FOX-215), set by a planner in draft. Not
	 * part of the spec either: goals may change without a new approval.
	 */
	concept?: ConceptLink;
	blocker?: Blocker;
	decisions: Decision[];
	/** Out-of-scope findings, oldest first; not spec (legacy rows read as []). */
	followups: Followup[];
	/** Steps outside the repo for the owner's hands (FOX-75); not spec (legacy rows read as []). */
	manualSteps: ManualStep[];
	/** What it made for the owner to open (FOX-323); not spec. Absent = none. */
	artifacts?: Artifact[];
	tests: { unit?: TestRun; e2e?: TestRun };
	/** Sessions that worked on it, oldest first. */
	sessions: string[];
	/**
	 * The owner's signed start grant from the last move to ready. The hub
	 * stores it; only the runner can tell whether it is good.
	 */
	authorization?: StartGrant;
	/** What the owner wrote for the last start, which the runner refused: no session got it. */
	refusedText?: string;
	/** When it last moved to ready with an authorization: the queue order. */
	approvedAt?: string;
	/**
	 * USD of all its sessions' claude turns (`total_cost_usd`), counted by
	 * the runner. Display only. Absent on tickets nothing has run on yet.
	 */
	costUsd?: number;
	/**
	 * The runner whose manager last started it (set by the hub on ticket op
	 * `start`). A ticket that ran on a runner goes back only to it, where
	 * its branch is. Absent on tickets that never started.
	 */
	ranOn?: RunnerId;
	/**
	 * FOX-177: the agent of ranOn it ran with (set with ranOn; a reassign
	 * clears it). The ticket goes back only to that agent.
	 */
	agent?: string;
	/**
	 * What the manager handed in with its move to review: the branch with
	 * all the ticket's work and the commit it pointed at (in the repo it ran
	 * in: the checkout of the runner that ran it). 驗收 merges
	 * exactly this commit. `subject` = the session's one line for the title
	 * of the squash commit (squashTitle); hand-ins from before it have none.
	 */
	delivery?: { branch: string; head: string; at: string; subject?: string };
	/** The full hash of the ticket's commit on the base, once Accept put it there. */
	commit?: string;
	/**
	 * Every squash commit an Accept made for the ticket, recorded before it
	 * was pushed: how a later look at the base knows which hand-in a commit
	 * holds (an Accept cut off after its push too). One that was given up is
	 * on no base, so it matches nothing.
	 */
	squashes?: Squash[];
	/**
	 * The owner's last reassign (FOX-65): the ticket moved from runner
	 * `from` (offline then) to `to`. `head` / `branch` = where the new
	 * runner's session starts (the last hand-in on fox-sync; absent = the
	 * base). `sessions` = every session the ticket had then: none of them
	 * is used again, and each runner closes and removes its own.
	 */
	handover?: Handover;
	/**
	 * Each runner's own running total of the ticket's cost (FOX-65), which
	 * `costUsd` sums: a runner reports only its own sessions.
	 */
	costs?: Partial<Record<RunnerId, number>>;
	/**
	 * Each runner's token totals and per-session shares (FOX-98), reported
	 * with its cost. Absent on tickets from before, or not run since.
	 * `ticketTokens(t)` sums them.
	 */
	usage?: Partial<Record<RunnerId, RunnerUsage>>;
	/**
	 * The runner's trial merge (`git merge-tree`, FOX-34) of the
	 * delivery's `head` into `base` (the branch checked out in the repo's
	 * runner's checkout) at `baseHead`: `files` = paths that would conflict, []
	 * = it merges cleanly. Not spec; only for a review ticket and its
	 * current delivery (the hub drops it on a new hand-in or leaving review).
	 */
	mergeCheck?: MergeCheck;
	/**
	 * Its session's test job waits for runners that are all offline
	 * (FOX-161): the session ended its turn and the ticket gave up its runner
	 * slot until the job ends. Not spec; dropped on any status change.
	 */
	waitingTest?: WaitingTest;
	/**
	 * A feature ticket's RED e2e job that waits in the queue while its
	 * session goes on (FOX-179): every runner it waits for was offline, so the
	 * ticket kept its slot. Not spec; gone once its result reached the
	 * session.
	 */
	redTest?: RedTest;
	/** Its session was stopped by an error (FOX-357). Not spec; dropped on any status change but one to blocked. */
	sessionStop?: SessionStop;
	createdAt: string;
	updatedAt: string;
}

/**
 * A ticket as the list gives it. Each field has a Ticket's shape with the
 * texts left out, so a whole Ticket is a TicketRow too.
 */
export interface TicketRow
	extends Pick<
		Ticket,
		| "id"
		| "title"
		| "kind"
		| "repo"
		| "status"
		| "weight"
		| "priority"
		| "dependsOn"
		| "ranOn"
		| "agent"
		| "approvedAt"
		| "updatedAt"
		| "costUsd"
		| "waitingTest"
		| "mergeCheck"
	> {
	booking?: Pick<Booking, "usd">;
	bookingBaseline?: Pick<BookingBaseline, "usd">;
	blocker?: Pick<Blocker, "at" | "by">;
	delivery?: Pick<NonNullable<Ticket["delivery"]>, "head" | "at">;
	handover?: Pick<Handover, "at">;
	sessionStop?: Pick<SessionStop, "at">;
	authorization?: Pick<StartGrant, "type">;
	decisions: Pick<Decision, "review">[];
	manualSteps?: Pick<ManualStep, "when" | "doneAt">[];
	followups?: FollowupMark[];
}

/**
 * The tickets a search finds: every one (`ids`), and those of them found by
 * their commit (`commit`), which no filter hides.
 */
export interface TicketMatches {
	ids: number[];
	commit: number[];
}

/** What a followup's status and count are worked out from. */
export interface FollowupMark
	extends Pick<
		Followup,
		"id" | "severity" | "convertedTo" | "planning" | "planClosed"
	> {
	closed?: Pick<FollowupClosed, "as" | "into">;
	seen?: Pick<FollowupSeen, "ticket">[];
}

/**
 * A running ticket whose session waits for a test job (FOX-161): `job` and
 * its `kind`, the runners it waits for (all offline), since when (hub
 * clock). `due` = the job ended and the runner wakes the session as soon
 * as it gets a slot again: the ticket counts as running again.
 */
export interface WaitingTest {
	job: string;
	kind: TestKind;
	runners: RunnerId[];
	since: string;
	due?: boolean;
	/** The ticket's deferred RED job (FOX-179), waited for too. */
	red?: string;
}

/** A deferred RED e2e job (FOX-179): its id, its snapshot commit, since when (hub clock). */
export interface RedTest {
	job: string;
	commit: string;
	since: string;
}

/** The ticket gave up its runner slot for a test job (FOX-161, not due yet). */
export const waitsForTest = (t: TicketRow): boolean =>
	t.status === "running" && !!t.waitingTest && !t.waitingTest.due;

export interface Handover {
	from: RunnerId;
	to: RunnerId;
	at: string;
	head?: string;
	branch?: string;
	sessions: string[];
}

export interface MergeCheck {
	head: string;
	base: string;
	baseHead: string;
	files: string[];
	at: string;
}

/** At most this many conflicted paths are kept on a merge check. */
export const MAX_MERGE_FILES = 200;

/**
 * The files `t` would conflict on if 驗收 merged it now: only for a ticket
 * in review whose check is of its current delivery; undefined otherwise or
 * when it merges cleanly.
 */
export function mergeConflicts(
	t: Pick<TicketRow, "status" | "delivery" | "mergeCheck">,
): string[] | undefined {
	const m = t.mergeCheck;
	if (t.status !== "review" || !m || m.head !== t.delivery?.head) return;
	return m.files.length ? m.files : undefined;
}

export interface TicketEvent {
	at: string;
	/** "user", "runner" or a session id. */
	by: string;
	kind:
		| "created"
		| "edited"
		| "status"
		| "progress"
		| "blocker"
		| "decision"
		| "review"
		| "test"
		| "priority"
		| "booking"
		| "depends"
		| "followup"
		| "manual"
		| "reassign"
		| "artifact"
		| "ac";
	text: string;
}

/** What the user writes; everything else is filled in as work happens. */
export interface TicketSpec {
	title: string;
	repo: string;
	story: string;
	/** Criterion texts, in order; ids are assigned AC1… */
	acceptance: string[];
	weight: Weight;
	kind: TicketKind;
}

/**
 * The ticket without its images (FOX-97) and its blocker's (FOX-176): what
 * lists and runner frames carry.
 */
export function withoutImages<
	T extends { images?: unknown; blocker?: Blocker },
>(t: T): Omit<T, "images"> {
	const { images: _, ...rest } = t;
	if (!rest.blocker?.images) return rest;
	const { images: __, ...blocker } = rest.blocker;
	return { ...rest, blocker };
}

/** How a ticket's id is written everywhere people or sessions read it: FOX-42. */
export const ticketRef = (id: number): string => `FOX-${id}`;

const COMMIT_PREFIX: Record<TicketKind, string> = {
	feature: "feat",
	bug: "fix",
	refactor: "refactor",
	docs: "docs",
	art: "art",
};

/** What the title of a ticket's squash commit starts with, by its kind: "feat". */
export const commitPrefix = (t: { kind?: unknown }): string =>
	COMMIT_PREFIX[kindOf(t)];

/** The title of a ticket's squash commit: its kind's prefix and the hand-in's description. */
export const squashTitle = (t: { kind?: unknown }, subject: string): string =>
	`${commitPrefix(t)}: ${subject}`;

/** The longest commit description a hand-in may give. */
export const MAX_SUBJECT = 120;

const OWN_PREFIX = new RegExp(
	`^(?:${Object.values(COMMIT_PREFIX).join("|")})(?:\\([^)]*\\))?!?:`,
	"i",
);

/** Why `v` cannot be a hand-in's commit description (`--subject`); undefined = fine. */
export function subjectProblem(v: unknown): string | undefined {
	const want =
		"ticket status review needs --subject with a one-line description of the change, the title of its commit on the base";
	const subject = typeof v === "string" ? v.trim() : "";
	if (!subject) return want;
	if (/[\r\n]/.test(subject)) return `${want}: this one has several lines`;
	if (subject.length > MAX_SUBJECT)
		return `${want}: this one is over ${MAX_SUBJECT} characters`;
	if (/FOX-\d/i.test(subject))
		return `${want}: leave out the ticket number (${subject}), the ticket keeps the commit's hash instead`;
	if (OWN_PREFIX.test(subject))
		return `${want}: leave out the prefix (${subject}), it comes from the ticket's kind`;
}

/** Whether `query` is (the start of) the hash of one of `t`'s commits. */
export function matchesCommit(
	t: Pick<Ticket, "commit" | "squashes">,
	query: string,
): boolean {
	const q = query.trim().toLowerCase();
	return (
		/^[0-9a-f]{4,64}$/.test(q) &&
		[t.commit, ...(t.squashes ?? []).map((s) => s.commit)].some((c) =>
			c?.startsWith(q),
		)
	);
}

/**
 * The trailer a squash commit named its ticket with before the ticket kept
 * the commit's hash (still on the bases, still recognised).
 */
export const TICKET_TRAILER = "Fox-Ticket";

/** The trailer it named the handed-in commit with (#41). */
export const HEAD_TRAILER = "Fox-Head";

/** A `git log` format placeholder for the value of trailer `key`. */
export const trailerValue = (
	key: typeof TICKET_TRAILER | typeof HEAD_TRAILER,
	separator: string,
) => `%(trailers:key=${key},valueonly,separator=${separator})`;

/**
 * The shell command that lists ticket `id`'s squash commits from before the
 * ticket kept their hash on the checked-out branch, by the trailer (any
 * subject form; --grep would also match the branch messages a squash body
 * copies).
 */
export const squashLookup = (id: number): string =>
	`git log --first-parent --format='%H ${trailerValue(TICKET_TRAILER, "%x20")}' | grep ' ${id}$'`;

/**
 * A ticket id as given: a positive whole number, or a string "42", "#42" or
 * "FOX-42" (any case, surrounding space ignored); "NH-" + the number is the
 * same ticket as written before the project's rename (FOX-172). Anything
 * else → undefined.
 */
export function parseTicketId(v: unknown): number | undefined {
	const m =
		typeof v === "string"
			? /^(?:#|FOX-|NH-)?(\d+)$/i.exec(v.trim())
			: undefined;
	const n = m ? Number(m[1]) : v;
	return typeof n === "number" && Number.isSafeInteger(n) && n > 0
		? n
		: undefined;
}

/** At most this many prerequisites per ticket. */
export const MAX_DEPENDS = 50;

/**
 * A `dependsOn` value as given (API body, planner flag): a list of ticket
 * ids (parseTicketId), deduplicated, in the order given. Whether they exist is the store's.
 */
export function parseDependsOn(v: unknown): number[] | string {
	if (!Array.isArray(v) || v.length > MAX_DEPENDS)
		return `dependsOn must be a list of ticket ids (≤${MAX_DEPENDS})`;
	const out: number[] = [];
	for (const x of v) {
		const n = parseTicketId(x);
		if (n === undefined)
			return `dependsOn: ${JSON.stringify(x)} is not a ticket id`;
		if (!out.includes(n)) out.push(n);
	}
	return out;
}

/** A ticket's prerequisites; tickets stored before they existed have none. */
export const dependsOf = (t: { dependsOn?: unknown }): number[] =>
	Array.isArray(t.dependsOn)
		? t.dependsOn.filter((x): x is number => Number.isSafeInteger(x))
		: [];

/** A prerequisite as another ticket sees it. */
export interface DependencyInfo {
	id: number;
	/** undefined: no such ticket (counts as not met). */
	status?: TicketStatus;
	title?: string;
	/** Its handed-in branch, if it got that far (may be merged and gone). */
	delivery?: { branch: string; head: string };
	/** Its commit on the base (Ticket.commit). */
	commit?: string;
	ranOn?: RunnerId;
}

/** Met = the prerequisite is done; anything else (review, cancelled, missing) is not. */
export const dependencyMet = (d: { status?: TicketStatus }) =>
	d.status === "done";

/** What is read of a prerequisite; a list row has no branch or commit. */
type DependencySource = Pick<Ticket, "id" | "status" | "title" | "ranOn"> & {
	delivery?: { branch?: string; head: string };
	commit?: string;
};

/** What `t`'s prerequisites are now, from the tickets in `all`. */
export function dependencies(
	t: { dependsOn?: unknown },
	all: readonly DependencySource[],
): DependencyInfo[] {
	return dependsOf(t).map((id) => {
		const d = all.find((x) => x.id === id);
		if (!d) return { id };
		return {
			id,
			status: d.status,
			title: d.title,
			...(d.delivery?.branch && {
				delivery: { branch: d.delivery.branch, head: d.delivery.head },
			}),
			...(d.commit && { commit: d.commit }),
			...(d.ranOn && { ranOn: d.ranOn }),
		};
	});
}

/** The prerequisites of `t` that are not met (not done), in its order. */
export const unmetDependencies = (
	t: { dependsOn?: unknown },
	all: readonly DependencySource[],
) => dependencies(t, all).filter((d) => !dependencyMet(d));

/**
 * FOX-132: the story still has its "Open questions" section (未決問題 in
 * drafts from before FOX-193), i.e. a line that is just that heading, with or
 * without leading #s and a trailing colon. Such a draft is still being
 * planned and cannot be approved.
 */
export const hasOpenQuestions = (story: string): boolean =>
	OPEN_HEADING.test(story);

const OPEN_HEADING = /^\s*#*\s*(?:Open questions|未決問題)\s*[：:]?\s*$/im;

/**
 * FOX-184: how many items the "Open questions" section lists: the lines
 * starting with - or a number between its heading and the next markdown
 * heading (or the end). undefined = no such section.
 */
export function openQuestionCount(story: string): number | undefined {
	const lines = story.split("\n");
	const at = lines.findIndex((l) => OPEN_HEADING.test(l));
	if (at < 0) return undefined;
	let n = 0;
	for (const l of lines.slice(at + 1)) {
		if (/^\s*#/.test(l)) break;
		if (/^\s*(-|\d)/.test(l)) n++;
	}
	return n;
}

/**
 * FOX-184: what a planning session's drafts wait for, shown on its row
 * while it is idle: open questions (`open`, summed over its drafts; 0 =
 * a section with no countable item) or none left ("ready").
 */
export type PlanningState = { open: number } | "ready";

/** The state of a session whose draft stories are `stories` (none: undefined). */
export function planningState(stories: string[]): PlanningState | undefined {
	if (!stories.length) return undefined;
	const counts = stories.map(openQuestionCount);
	if (counts.every((n) => n === undefined)) return "ready";
	return { open: counts.reduce<number>((a, n) => a + (n ?? 0), 0) };
}

/** The row's text for `p`. */
export const planningLabel = (p: PlanningState) =>
	p === "ready"
		? "Ready to approve"
		: p.open
			? `Open questions: ${p.open}`
			: "Open questions";

/** Status changes the user may make by hand. */
export const USER_TRANSITIONS: Record<TicketStatus, TicketStatus[]> = {
	draft: ["ready", "cancelled"],
	ready: ["draft", "cancelled"],
	running: ["cancelled"],
	blocked: ["ready", "cancelled"],
	review: ["done", "ready", "cancelled"],
	done: [],
	cancelled: ["draft"],
};

/** Statuses a session may set on its own ticket. */
export const SESSION_STATUSES: TicketStatus[] = ["running", "review"];

export const TICKET_STATUSES = Object.keys(USER_TRANSITIONS) as TicketStatus[];

/**
 * FOX-109: a planner's or ticket session's `ticket list` row: enough to pick
 * a ticket to `ticket show N`, no story or images.
 */
export interface TicketSummary {
	id: string;
	title: string;
	status: TicketStatus;
	repo: string;
	weight: Weight;
	dependsOn: string[];
}

export const ticketSummary = (t: Ticket): TicketSummary => ({
	id: ticketRef(t.id),
	title: t.title,
	status: t.status,
	repo: t.repo,
	weight: t.weight,
	dependsOn: dependsOf(t).map(ticketRef),
});

/** FOX-109: how many of its newest events `ticket show N` of any ticket carries. */
export const SHOW_EVENTS = 50;

const MAX = { title: 200, repo: 4096, story: 50_000, criterion: 2000 };

export function parseSpec(v: unknown): TicketSpec | string {
	if (typeof v !== "object" || v === null || Array.isArray(v))
		return "ticket must be an object";
	const o = v as Record<string, unknown>;
	const s = (k: keyof typeof MAX) => {
		const x = o[k];
		return typeof x === "string" && x.trim() && x.length <= MAX[k]
			? x.trim()
			: undefined;
	};
	const title = s("title");
	if (!title) return "title is required (≤200)";
	const repo = s("repo");
	// A listed repo's name (FOX-59); the hub checks it against the list.
	if (!repo) return "repo is required (the repo's name on the repo list)";
	const story = s("story");
	if (!story) return "story is required";
	if (!Array.isArray(o.acceptance) || o.acceptance.length > 50)
		return "acceptance must be a list (≤50)";
	const acceptance: string[] = [];
	for (const c of o.acceptance) {
		if (typeof c !== "string" || c.length > MAX.criterion)
			return "each acceptance criterion is a string (≤2000)";
		if (c.trim()) acceptance.push(c.trim());
	}
	const weight = o.weight ?? "light";
	if (weight !== "light" && weight !== "heavy")
		return "weight must be light or heavy";
	const kind = o.kind ?? "feature";
	if (!isTicketKind(kind)) return KIND_ERROR;
	return { title, repo, story, acceptance, weight, kind };
}

/**
 * Pass/fail counts and per-criterion results from a test run's output:
 * TAP (`# pass N`, `# fail N`, `ok … [FOX-7 AC1]`, `not ok … [FOX-7 AC1]`),
 * summed when several summaries are printed (npm workspaces). Only the tags
 * of `ticket` count (FOX-67): another ticket's `[FOX-8 AC1]` and an untagged
 * `[AC1]` are someone else's (or nobody's) criteria; with no ticket, none.
 * A line with a `# SKIP` or `# TODO` directive did not really run (or may
 * fail), so it counts for no criterion (FOX-78); the totals stay the summary's.
 * `killed` (FOX-186): the run was cut short, so the tests after the last
 * summary are counted one by one (`tapUnsummed`).
 */
export function parseTestOutput(
	out: string,
	ticket?: number,
	killed = false,
): {
	pass: number;
	fail: number;
	criteria: Record<string, "passing" | "failing">;
} {
	let { pass, fail } = killed ? tapUnsummed(out) : { pass: 0, fail: 0 };
	const criteria: Record<string, "passing" | "failing"> = {};
	for (const line of out.split("\n")) {
		const sum = /^#\s+(pass|fail)\s+(\d+)\s*$/.exec(line);
		if (sum) {
			if (sum[1] === "pass") pass += Number(sum[2]);
			else fail += Number(sum[2]);
			continue;
		}
		const t = /^\s*(not ok|ok)\b/.exec(line);
		if (!t || TAP_DIRECTIVE.test(line)) continue;
		for (const m of line.matchAll(/\[FOX-(\d+) (AC\d+)\]/g)) {
			if (Number(m[1]) !== ticket) continue;
			// One failing test fails the criterion.
			if (t[1] === "not ok") criteria[m[2]] = "failing";
			else if (criteria[m[2]] !== "failing") criteria[m[2]] = "passing";
		}
	}
	return { pass, fail, criteria };
}
