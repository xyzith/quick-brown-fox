import type {
	AnswerPictures,
	Blocker,
	ImageAttachment,
	ManualStep,
	ManualWhen,
	Priority,
	Repo,
	RunnerId,
	ShownArtifact,
	StartBlock,
	Ticket,
	TicketEvent,
	TicketRow,
	TicketStatus,
} from "../../../shared/src/index.ts";
import {
	approvalNote,
	type CandidateAnswer,
	candidateAnswerText,
	candidateCount,
	countText,
	dateTimeText,
	dependencies,
	firstHoldEnd,
	followupsOf,
	followupViewsOf,
	handlesRepo,
	hasOpenQuestions,
	hitRate,
	type LinkedConcept,
	MANUAL_WHEN_LABEL,
	manualPending,
	manualStepsOf,
	mergeConflicts,
	pctText,
	picksCandidate,
	plannerOf,
	priorityOf,
	quotaNextChange,
	reassignBlock,
	resourceAnswersText,
	resourceGroups,
	reviewChecked,
	runnersInOrder,
	sumContextStats,
	testRunNote,
	ticketRef,
	ticketSessions,
	ticketTokens,
	USD_MAX,
	USER_TRANSITIONS,
	unmetDependencies,
	usdText,
	writeRatio,
} from "../../../shared/src/index.ts";
import { backButton } from "./back-button.ts";
import type { KeywordStore } from "./keyword-store.ts";
import "./attach.ts";
import type { FoxAttach } from "./attach.ts";
import { cloudMark } from "./cloud-mark.ts";
import "./confirm.ts";
import type { FoxConfirm } from "./confirm.ts";
import { answer, BusyKeys, el, reconcile, request } from "./dom.ts";
import "./followup.ts";
import { type FormSubmit, formText } from "./form.ts";
import "./resource-pick.ts";
import { renderInline, renderMarkdown } from "./markdown.ts";
import { conceptHref, sessionHref, ticketHref } from "./router.ts";
import { fillRunnerSelect } from "./runner-select.ts";
import "./tag.ts";
import "./thumbs.ts";
import { plural } from "./plural.ts";
import {
	cancelledDeps,
	checkTags,
	depLabel,
	depsField,
	e2eTag,
	emit,
	holdText,
	idsOf,
	kindTag,
	moveLabel,
	NO_BOARD,
	prioIcon,
	prioritySelect,
	type RunnerBoard,
	repoTag,
	rerunWhile,
	runnerName,
	runnerState,
	runnerStatus,
	startAgent,
	startBlockOf,
	statusTag,
	stoppedTag,
	type WaitReason,
	waitReasons,
	waitTestText,
	who,
} from "./ticket-util.ts";

const fileList = (files: string[]) =>
	el("ul", {}, ...files.map((f) => el("li", {}, el("code", {}, f))));

/** What cancelling a ticket past draft does (FOX-102), said before it is confirmed. */
const CANCEL_NOTE =
	"Cancelling stops its sessions and deletes their worktrees and branches, including the branch handed in to fox-sync. This cannot be undone.";

/** " · hit 92.1% · write 3.4%" after the cost, for a ticket with tokens (FOX-98). */
function usageText(t: Ticket): string {
	const tokens = ticketTokens(t);
	return tokens
		? ` · hit ${pctText(hitRate(tokens))} · write ${pctText(writeRatio(tokens))}`
		: "";
}

/**
 * "Turns 12 · Peak context 345,678" for one of the ticket's sessions
 * (FOX-114, from its usage share on any runner); "—" for what is unknown.
 */
function contextText(t: Ticket, sid: string): string {
	const s = sumContextStats(ticketSessions(t).filter((u) => u.session === sid));
	return `Turns ${countText(s.turns)} · Peak context ${countText(s.peakContext)}`;
}

/**
 * A typed note, trimmed (none if blank). Not cleared: a refused move keeps
 * the text; one that goes through changes the status and #field drops the box.
 */
function noteOf(text: string): string | undefined {
	return text.trim() || undefined;
}

/** The booking in force and where it comes from. */
function bookingText({ booking: b, bookingBaseline: h }: Ticket): string {
	const history =
		h &&
		`from history, the median of the last ${plural(h.tickets, "done ticket")}${{ class: " of its weight and size", weight: " of its weight", all: "" }[h.basis]}`;
	if (!b)
		return h
			? `Booking: ${usdText(h.usd)}, ${history}`
			: "Booking: none, no done ticket to go by yet";
	return `Booking: ${usdText(b.usd)}, set by the ${b.by}${b.reason ? `: ${b.reason}` : ""}${h ? ` (${usdText(h.usd)} ${history})` : ""}`;
}

/** What the detail asks `<fox-tickets>` to do (it signs, calls the hub, reloads). */
export type TicketAction =
	| {
			a: "move";
			to: TicketStatus;
			prompt?: string;
			/** With the answer to an art ticket's candidates (FOX-218). */
			images?: ImageAttachment[];
	  }
	| { a: "priority"; priority: Priority }
	| { a: "booking"; usd: number | null }
	| { a: "depends"; dependsOn: string[] }
	| { a: "overrule"; decision: string; note: string }
	| { a: "start"; prompt: string; runner?: RunnerId; agent?: string }
	| { a: "manualAdd"; title: string; note: string; when: ManualWhen }
	| { a: "manualDone"; step: string; done: boolean }
	| { a: "manualDelete"; step: string }
	| { a: "accept" }
	| { a: "reassign"; runner: RunnerId };

export interface TicketActionDetail {
	ticket: Ticket;
	action: TicketAction;
}

/** `GET /admin/api/tickets/:id`; `concept`: null once it was deleted. */
export interface TicketDetail {
	ticket: Ticket;
	events: TicketEvent[];
	concept?: LinkedConcept | null;
	/** The follow-ups linked to it, with the ticket that recorded each. */
	fromFollowups?: { ref: string; ticket: number; title: string }[];
	/** The images of the owner's answers (FOX-218), oldest first. */
	answerImages?: AnswerPictures[];
	/** What the ticket made that can be looked at or run (FOX-323). */
	artifacts?: ShownArtifact[];
}

/**
 * <fox-ticket-detail>: one ticket. Spec, blocker, priority, prerequisites,
 * criteria, tests, decisions (推翻), status moves, 解除卡點 / 驗收 / 開工, its
 * sessions and log. `<fox-tickets>` sets `data` (the ticket, its events and
 * the whole list for prerequisites) whenever the hub says it changed; without
 * `list` (not there yet, FOX-298) what needs it says it is loading; the
 * element fires `fox-ticket-action`, `fox-ticket-edit`, `fox-ticket-back` and
 * `fox-open-session`; prerequisites and sessions are hash links (router.ts).
 *
 * Every field the owner types in (補充指示, the 推翻 note, the 解除卡點
 * answer, 前提工單, the priority select) is built once per ticket and kept in
 * place across updates, so a push from the hub never eats it.
 */
export class FoxTicketDetail extends HTMLElement {
	#built = false;
	#d?: TicketDetail & { list?: TicketRow[] };
	/** Fields that hold typing, by what they are for; reset for another ticket. */
	readonly #fields = new Map<string, HTMLElement>();
	#fieldsOf?: number;
	/** Steps the ticket had when 新增人工步驟 was sent, until the new one shows. */
	#manualSent?: number;
	/** The prerequisites last put in the 前提工單 field. */
	#dependsShown = "";
	/** What the booking box last showed of the hub's. */
	#bookingShown = "";

	/** The hub's repo list (which runner can run a ticket, the repo tag's colour). */
	repos: readonly Repo[] = [];
	keywords?: KeywordStore;
	#runner: RunnerBoard = NO_BOARD;
	/** Re-renders every RERUN_MS while what shows may change by time alone. */
	#rerun?: ReturnType<typeof setInterval>;

	connectedCallback() {
		if (this.#built) {
			this.#render();
			return;
		}
		this.#built = true;
		this.classList.add("pane", "new", "ticket");
		this.#render();
	}

	disconnectedCallback() {
		clearInterval(this.#rerun);
		this.#rerun = undefined;
	}

	set data(d: TicketDetail & { list?: TicketRow[] }) {
		this.#d = d;
		this.#render();
	}

	/** The runners as the page last heard (online, quota, limits, order). */
	set runner(r: RunnerBoard) {
		this.#runner = r;
		this.#render();
	}

	/** The ticket shown, if loaded. */
	get ticketId(): number | undefined {
		return this.#d?.ticket.id;
	}

	/** Sends `action` up; settles once <fox-tickets> has done it and reloaded. */
	#act(action: TicketAction): Promise<unknown> {
		const t = this.#d?.ticket;
		return t
			? request<TicketActionDetail>(this, "fox-ticket-action", {
					ticket: t,
					action,
				})
			: Promise.resolve();
	}

	/**
	 * Actions out from this page's buttons, by `#key` (FOX-84): a button
	 * rebuilt by a render meanwhile shows busy too.
	 */
	readonly #busy = new BusyKeys();
	/** The spec's images (FOX-97); it hides itself when there are none. */
	readonly #thumbs = el("fox-thumbs");
	/** The blocker's pictures to pick from (FOX-176). */
	readonly #candidates = Object.assign(el("fox-thumbs"), {
		numbered: "Image" as const,
	});
	/** Its pictures only to compare with (FOX-218). */
	readonly #comparisons = Object.assign(el("fox-thumbs"), {
		numbered: "Comparison" as const,
	});
	/** Whose pictures those two show (`#blockerImages`). */
	#picturesOf = "";

	/** `k` for the ticket shown: another ticket's button is not busy. */
	#key(k: string): string {
		return `${this.#d?.ticket.id}:${k}`;
	}

	/** `action` from `button`, which shows busy until it is done (FOX-84). */
	#actFrom(k: string, button: HTMLButtonElement, action: TicketAction) {
		void this.#busy.run(this.#key(k), button, this.#act(action));
	}

	/** `button`, busy while the action under `k` is out. */
	#mark<B extends HTMLButtonElement>(k: string, button: B): B {
		return this.#busy.mark(this.#key(k), button);
	}

	/** Field keys the render in progress used; the others are dropped after it. */
	#used = new Set<string>();

	/** The field for `key`, made once by `make` (per ticket, while it shows). */
	#field<T extends HTMLElement>(key: string, make: () => T): T {
		this.#used.add(key);
		let f = this.#fields.get(key);
		if (!f) {
			f = make();
			this.#fields.set(key, f);
		}
		return f as T;
	}

	/** A field whose text has its keywords marked, the ticket's repo's. */
	#marked(key: string, make: () => HTMLElement): HTMLElement {
		const repo = this.#d?.ticket.repo ?? "";
		return this.#field(`${repo}:${key}`, () => {
			const field = make();
			void this.keywords?.mark([field], repo);
			return field;
		});
	}

	/**
	 * `text` as markdown (FOX-352), after `lead` on its first line. Kept while
	 * the text stays the same: a render never undoes a code block's scroll or
	 * a selection, nor swaps the block under a click.
	 */
	#md(
		spec: `div.${string}`,
		place: string,
		text: string,
		lead = "",
	): HTMLElement {
		return this.#marked(`md:${place}:${text}`, () => {
			const blocks = renderMarkdown(text);
			if (lead) {
				// A list or a code block starts below the lead, not beside it.
				if (blocks[0]?.localName !== "p") blocks.unshift(el("p"));
				blocks[0].prepend(lead);
			}
			return el(spec, {}, ...blocks);
		});
	}

	#back() {
		return backButton(() => emit(this, "fox-ticket-back", null));
	}

	/** What the blocker shows to pick from, each with its number, then what to compare with. */
	#blockerImages(t: Ticket & { blocker: Blocker }) {
		const b = t.blocker;
		const groups = resourceGroups(b);
		// FOX-292: the form shows each resource's own.
		if (t.status === "blocked" && picksCandidate(t) && groups.length) return [];
		// Set once per blocker: every load has new objects, which would build the
		// thumbnails anew and start an animation over (FOX-293).
		const of = `${b.by} ${b.at}`;
		if (this.#picturesOf !== of) {
			this.#picturesOf = of;
			const images = b.images ?? [];
			const n = candidateCount(b);
			this.#candidates.images = groups.length ? [] : images.slice(0, n);
			this.#comparisons.images = images.slice(n);
		}
		return [
			...groups.flatMap(({ name, first, count }) => [
				el("strong", {}, name),
				this.#field(`candidates:${of}:${first}`, () =>
					Object.assign(el("fox-thumbs"), {
						numbered: "Image" as const,
						first,
						images: (b.images ?? []).slice(first - 1, first - 1 + count),
					}),
				),
			]),
			this.#candidates,
			this.#comparisons,
		];
	}

	/** The images the owner sent with answers to candidates (FOX-218). */
	#answerImages(answers: AnswerPictures[]) {
		return this.#card(
			"answer-images",
			"Images sent with answers",
			answers.flatMap(({ at, where, images }) => {
				const thumbs = this.#field(`answer-images:${at}`, () =>
					el("fox-thumbs"),
				);
				thumbs.images = images;
				return [el("div.sub", {}, `${where} (${dateTimeText(at)})`), thumbs];
			}),
		);
	}

	/** What the ticket made (FOX-323): its pictures, where it is, how to run it. */
	#artifacts(artifacts: ShownArtifact[]) {
		return this.#card(
			"artifacts",
			"Artifacts",
			artifacts.map((a) =>
				// Built once per recording, so a reload keeps an animation playing.
				this.#field(`artifact:${a.title} ${a.at}`, () => {
					const { run } = a;
					return el(
						"div.artifact",
						{},
						el("strong", {}, a.title),
						el("code", {}, a.path),
						a.images.length > 0 &&
							Object.assign(el("fox-thumbs"), { images: a.images }),
						...(run
							? [
									el("pre.artifact-command", {}, run.command),
									el(
										"div.actions",
										{},
										Object.assign(
											el("button.small", { type: "button" }, "Copy command"),
											{ onclick: () => emit(this, "fox-copy", run.command) },
										),
									),
									el("div.sub", {}, run.note),
								]
							: []),
					);
				}),
			),
		);
	}

	/** The ticket's images as thumbnails (a click shows one big). */
	#images(t: Ticket) {
		this.#thumbs.images = t.images ?? [];
		return this.#thumbs;
	}

	#render() {
		if (!this.#built) return;
		const d = this.#d;
		if (!d) {
			reconcile(this, [this.#back(), el("p.sub", {}, "Loading…")]);
			return;
		}
		const t = d.ticket;
		if (this.#fieldsOf !== t.id) {
			this.#fields.clear();
			this.#fieldsOf = t.id;
			this.#manualSent = undefined;
			this.#dependsShown = depsField(t);
			this.#bookingShown = "";
		}
		this.#used = new Set();
		this.#block =
			t.status === "ready" && d.list
				? startBlockOf(
						t,
						this.#runner,
						d.list,
						this.repos,
						Date.now(),
						this.#pick(t),
					)
				: undefined;
		this.#reasons =
			t.status === "ready" && d.list
				? waitReasons(
						t,
						this.#runner,
						d.list,
						this.repos,
						undefined,
						this.#pick(t),
					)
				: [];
		// FOX-104: a refactor, docs or art ticket's criteria are review-checked.
		const checked = reviewChecked(t);
		const tests = (k: "unit" | "e2e") => {
			const r = t.tests[k];
			const counts = r
				? `${r.pass} passed / ${r.fail} failed${testRunNote(r)} · ${dateTimeText(r.at)}`
				: "not run yet";
			if (k === "unit" || !r) return el("div.sub", {}, `${k}: ${counts}`);
			// What a timed out run did not finish (FOX-186).
			const left = r.unfinished?.length
				? [el("div.sub", {}, "Not finished:"), fileList(r.unfinished)]
				: [];
			if (!r.files && !left.length)
				return el("div.sub", {}, `e2e: full · ${counts}`);
			// A partial run's files (FOX-72) fold under the scope; the box is
			// kept across re-renders so a hint does not close it.
			const files = this.#field("e2e-files", () => el("details.test-files"));
			reconcile(files, [
				el(
					"summary.sub",
					{},
					`e2e: ${r.files ? `partial: ${plural(r.files.length, "file")}` : "full"} · ${counts}`,
				),
				r.files && fileList(r.files),
				...left,
			]);
			return files;
		};
		reconcile(this, [
			el(
				"div.chat-head",
				{},
				this.#back(),
				el("strong", {}, prioIcon(t), `${ticketRef(t.id)} ${t.title}`),
				kindTag(t),
				el(
					"span.sub",
					{},
					repoTag(t.repo, this.repos),
					" ",
					statusTag(t),
					` ${t.weight === "heavy" ? "Heavy" : "Light"} · ${t.repo}${t.ranOn ? ` · ran on ${runnerName(this.#runner, t.ranOn)}` : ""}${t.costUsd === undefined ? "" : ` · cost $${t.costUsd.toFixed(2)}`}${usageText(t)}`,
				),
			),
			t.commit && el("p.sub.commit", {}, "Commit ", el("code", {}, t.commit)),
			this.#waitTestNote(t),
			this.#stopNote(t),
			t.blocker &&
				this.#kept("blocker", "div.blocker", [
					el(
						"strong",
						{},
						`${t.status === "blocked" ? "Blocker" : "Last blocker"}: ${t.blocker.where}`,
					),
					this.#md("div.md", "need", t.blocker.need, "Needs from you: "),
					t.blocker.tried
						? this.#md("div.md.sub", "tried", t.blocker.tried, "Tried: ")
						: "",
					...this.#blockerImages({ ...t, blocker: t.blocker }),
					this.#holdNote(t),
				]),
			// FOX-110: the actions first, so they show without scrolling.
			this.#card("actions", "Actions", [
				this.#kept("actions", "div.actions", this.#actions(t, d.events)),
				this.#startBox(t, d.list),
				this.#priorityRow(t),
				this.#bookingRow(t),
				this.#dependsRow(t, d.list),
			]),
			this.#card("story", "Story", [
				this.#md("div.md", "story", t.story),
				this.#images(t),
			]),
			!!d.artifacts?.length && this.#artifacts(d.artifacts),
			!!d.answerImages?.length && this.#answerImages(d.answerImages),
			d.concept !== undefined && this.#conceptCard(d.concept),
			this.#card(
				"criteria",
				`Acceptance criteria (${checked ? "review-checked" : "e2e"})`,
				[this.#criteria(t, checked)],
			),
			this.#card("tests", "Tests", [
				tests("unit"),
				tests("e2e"),
				...(t.tests.e2e?.cloud
					? [el("div.sub", {}, "e2e ran in: ", cloudMark(t.tests.e2e.cloud))]
					: []),
			]),
			this.#decisions(t),
			this.#fromFollowups(d),
			this.#followups(d),
			this.#manualSteps(t),
			t.sessions.length > 0 &&
				this.#card(
					"session",
					"Session",
					t.sessions.map((sid) =>
						el(
							"div.ticket-session",
							{},
							el("a.link", { href: sessionHref(sid) }, sid.slice(0, 8)),
							el("span.sub", {}, ` ${contextText(t, sid)}`),
						),
					),
				),
			this.#card("log", "Log", [
				el(
					"ul.log",
					{},
					...[...d.events]
						.reverse()
						.map((e) =>
							el(
								"li",
								{},
								el("span.sub", {}, `${dateTimeText(e.at)} · ${who(e.by)} · `),
								e.text,
							),
						),
				),
			]),
		]);
		// A field whose row went away (another status, an overruled decision)
		// starts empty if it comes back, as a fresh page would show it.
		for (const k of this.#fields.keys())
			if (!this.#used.has(k)) this.#fields.delete(k);
		this.#rerun = rerunWhile(this.#rerun, this.#changesByTime(), () =>
			this.#render(),
		);
	}

	/**
	 * The runner the owner picked for 開工 of a ticket without ranOn (FOX-59),
	 * once the picker exists; a ticket with ranOn goes to that one.
	 */
	#pick(t: Ticket): RunnerId | undefined {
		if (t.ranOn) return t.ranOn;
		const s = this.#fields.get("runner") as HTMLSelectElement | undefined;
		return s ? (s.value as RunnerId) : undefined;
	}

	/** 開工於: any runner (not revoked), first the one the scheduler would pick. */
	#runnerPicker(t: Ticket): HTMLSelectElement {
		const r = this.#runner;
		const live = () =>
			this.#live()
				.filter((id) => handlesRepo(runnerState(r, id), t.repo))
				.map((id) => ({ id, name: runnerName(r, id) }));
		const s = this.#field("runner", () => {
			const home =
				startAgent(t, r, this.#d?.list ?? [], this.repos)?.runner ?? r.order[0];
			const s = el("select", {});
			fillRunnerSelect(s, live());
			if (home) s.value = home;
			s.onchange = () => this.#render();
			return s;
		}) as HTMLSelectElement;
		// Runners approved, renamed or revoked since it was made (FOX-106).
		fillRunnerSelect(s, live());
		return s;
	}

	/** Why 開工 is off on the ready ticket shown, as of this render. */
	#block?: StartBlock;
	/** What keeps the ready ticket shown waiting, as of this render (FOX-178). */
	#reasons: WaitReason[] = [];

	/**
	 * Whether what shows may change by time alone: a quota or estimate block
	 * on 開工 lifting at a reset, or a held place (FOX-73) ending (its
	 * 保留名額, and a 開工 it kept off).
	 */
	#changesByTime(): boolean {
		if (!this.isConnected || !this.#d) return false;
		return (
			firstHoldEnd([...(this.#d.list ?? []), this.#d.ticket]) !== undefined ||
			this.#reasons.some((w) => quotaNextChange(w.quota) !== undefined)
		);
	}

	/**
	 * The concept it belongs to, the goals done once it is (FOX-215) and the
	 * refs its session can read (FOX-272).
	 */
	#conceptCard(c: LinkedConcept | null): HTMLElement {
		if (!c)
			return this.#card("concept", "Concept", [el("div.sub", {}, "Deleted")]);
		return this.#card("concept", "Concept", [
			el("a.link", { href: conceptHref(c.id) }, c.title),
			c.goals.length > 0 && el("div.sub", {}, "Goals done once accepted:"),
			...c.goals.map((g) =>
				el("div", {}, el("strong", {}, `${g.id} `), g.text),
			),
			c.refs.length > 0 && el("div.sub", {}, "Refs its session can read:"),
			...c.refs.map((r) =>
				el("div", {}, el("strong", {}, `${r.id} `), r.title),
			),
		]);
	}

	#criteria(t: Ticket, checked: boolean): HTMLElement {
		const list = this.#field("criteria", () => el("ul.criteria"));
		reconcile(
			list,
			t.acceptance.map((c) => {
				const row = this.#field(`criterion:${c.id}`, () => el("li"));
				row.className = checked ? (c.checked ? "passing" : "pending") : c.e2e;
				reconcile(row, [
					el("strong", {}, `${c.id} `),
					this.#marked(`ac:${c.id}:${c.text}`, () =>
						el("span", {}, ...renderInline(c.text)),
					),
					...(checked ? checkTags(c) : [e2eTag(c.e2e)]),
				]);
				return row;
			}),
		);
		return list;
	}

	/** Decisions, each with 推翻 (a note) unless already overruled. */
	#decisions(t: Ticket): HTMLElement | false {
		if (!t.decisions.length) return false;
		return this.#card(
			"decisions",
			"Decisions",
			t.decisions.map((dc) => {
				const box = this.#field(`decision:${dc.id}`, () => el("div"));
				box.className = `decision ${dc.review}${dc.reversible ? "" : " hard"}`;
				reconcile(box, [
					el(
						"strong",
						{},
						`${dc.id} ${dc.what}${dc.reversible ? "" : " (irreversible)"}`,
					),
					this.#md("div.md.sub", `why:${dc.id}`, dc.why, "Why: "),
					dc.options &&
						this.#md("div.md.sub", `options:${dc.id}`, dc.options, "Options: "),
					dc.review === "overruled"
						? el("div.sub.bad", {}, `Overruled: ${dc.note ?? ""}`)
						: this.#overrule(dc.id),
				]);
				return box;
			}),
		);
	}

	/**
	 * Followups the ticket's session left: each with 轉成草稿 (starts a
	 * planner), or a link to the planner on it, or to the draft it became.
	 */
	#followups(d: TicketDetail & { list?: TicketRow[] }): HTMLElement | false {
		const t = d.ticket;
		if (!followupsOf(t).length) return false;
		return this.#card(
			"followups",
			"Follow-ups",
			followupViewsOf(t, d.list ?? []).map((v) => {
				const item = this.#field(`followup:${v.f.id}`, () =>
					el("fox-followup"),
				);
				item.keywords = this.keywords;
				item.view = v;
				return item;
			}),
		);
	}

	/** The follow-ups this draft was planned from (FOX-362). */
	#fromFollowups(d: TicketDetail): HTMLElement | false {
		const from = d.fromFollowups ?? [];
		return (
			from.length > 0 &&
			this.#card(
				"from-followups",
				"From follow-ups",
				from.map((f) =>
					el(
						"div.from-followup",
						{},
						el("strong", {}, f.title),
						" ",
						el(
							"a.link",
							{ href: ticketHref(f.ticket), title: f.ref },
							ticketRef(f.ticket),
						),
					),
				),
			)
		);
	}

	/**
	 * 人工步驟 (FOX-75): steps outside the repo for the owner's hands, each
	 * with a checkbox, 驗收前／後 and 刪除, then a form to add one. A
	 * cancelled ticket only lists them.
	 */
	#manualSteps(t: Ticket): HTMLElement | false {
		const steps = manualStepsOf(t);
		const live = t.status !== "cancelled";
		if (!steps.length && !live) return false;
		return this.#card("manual", "Manual steps", [
			...steps.map((m) => this.#manualStep(m, live)),
			live && this.#manualAdd(steps.length),
		]);
	}

	#manualStep(m: ManualStep, live: boolean): HTMLElement {
		const box = this.#field(`manual:${m.id}`, () =>
			el("div.manual-step", { "data-manual": m.id }),
		);
		const check = this.#field(`manualCheck:${m.id}`, () => {
			const c = el("input", { type: "checkbox" });
			c.onchange = () =>
				this.#act({ a: "manualDone", step: m.id, done: c.checked });
			return c;
		});
		check.checked = Boolean(m.doneAt);
		check.disabled = !live;
		box.classList.toggle("done", Boolean(m.doneAt));
		reconcile(box, [
			el(
				"label.manual-head",
				{},
				check,
				el("strong", {}, `${m.id} ${m.title}`),
				el(
					"fox-tag",
					{ tone: m.when === "before" ? "ask" : "muted" },
					MANUAL_WHEN_LABEL[m.when],
				),
			),
			this.#md("div.md.sub", `note:${m.id}`, m.note),
			el(
				"div.sub",
				{},
				`${m.by === "user" ? "added by the owner" : "recorded by the session"} · ${dateTimeText(m.createdAt)}${m.doneAt ? ` · done ${dateTimeText(m.doneAt)}` : ""}`,
			),
			live &&
				el(
					"div.actions",
					{},
					this.#field(`manualDel:${m.id}`, () => {
						const b = el("button", {}, "Delete");
						b.onclick = () =>
							this.#actFrom(`manualDel:${m.id}`, b, {
								a: "manualDelete",
								step: m.id,
							});
						return b;
					}),
				),
		]);
		return box;
	}

	/** 新增人工步驟: title, note and 驗收前／後; kept across renders. */
	#manualAdd(count: number): HTMLElement {
		const title = this.#field("manualTitle", () =>
			el("input", { name: "title", required: true, maxlength: "200" }),
		);
		const note = this.#field("manualNote", () =>
			el("textarea", { name: "note", required: true }),
		);
		const when = this.#field("manualWhen", () =>
			el(
				"select",
				{ name: "when" },
				el("option", { value: "before" }, MANUAL_WHEN_LABEL.before),
				el("option", { value: "after" }, MANUAL_WHEN_LABEL.after),
			),
		);
		const fields = this.#field("manualFields", () =>
			el(
				"div.manual-fields",
				{},
				el("fox-field", { label: "Title", required: true }, title),
				el("fox-field", { label: "Note", required: true }, note),
				el("fox-field", { label: "When" }, when),
				el("button", { type: "submit" }, "Add manual step"),
			),
		);
		const form = this.#field("manualForm", () => {
			const f = el("fox-form", {}, fields);
			f.form.classList.add("manual-add");
			return f;
		});
		// Cleared once the hub has the step (a refusal keeps the text).
		if (this.#manualSent !== undefined && count > this.#manualSent) {
			this.#manualSent = undefined;
			title.value = "";
			note.value = "";
		}
		form.submit = (d) => {
			this.#manualSent = count;
			return this.#act({
				a: "manualAdd",
				title: formText(d, "title").trim(),
				note: formText(d, "note").trim(),
				when: formText(d, "when") === "after" ? "after" : "before",
			});
		};
		return form;
	}

	/**
	 * Status moves; a draft also has 編輯 and (made by a planner) 繼續討論.
	 * A move to ready (核准, 退回重做) has a 補充指示 box before it, signed
	 * with the authorization; it starts empty each time.
	 */
	#actions(t: Ticket, events: TicketEvent[]): HTMLElement[] {
		const open = t.status === "draft" && hasOpenQuestions(t.story);
		// Unblocking has its own row below (it carries the owner's answer).
		const moves = USER_TRANSITIONS[t.status]
			.filter((to) => !(t.status === "blocked" && to === "ready"))
			.flatMap((to): HTMLElement[] => {
				if (to === "cancelled") return [this.#cancelButton(t.status)];
				const note =
					to === "ready"
						? this.#field("approveNote", () =>
								el("input.approve-input", {
									placeholder: "Extra instructions (optional)",
								}),
							)
						: undefined;
				const go = this.#mark(
					`move:${to}`,
					el(
						to === "ready" && t.status === "draft"
							? "button.primary"
							: "button",
						{ disabled: to === "ready" && open },
						to === "done" && t.delivery
							? "Mark done (no merge)"
							: moveLabel(t.status, to),
					),
				);
				go.onclick = () => {
					const prompt = note && noteOf(note.value);
					this.#actFrom(`move:${to}`, go, { a: "move", to, prompt });
				};
				if (!note) return [go];
				if (!open) return [note, go];
				return [
					note,
					go,
					el(
						"span.sub.bad.open-questions",
						{},
						"Open questions left: finish planning first",
					),
				];
			});
		if (t.status !== "draft") return moves;
		const planner = plannerOf(events);
		const edit = Object.assign(el("button", {}, "Edit"), {
			onclick: () => emit(this, "fox-ticket-edit", t.id),
		});
		if (!planner) return [edit, ...moves];
		const talk = Object.assign(el("button", {}, "Continue planning"), {
			onclick: () => emit(this, "fox-open-session", planner),
		});
		return [talk, edit, ...moves];
	}

	/**
	 * 取消工單 → Cancel ticket／Keep (FOX-91): one element per ticket shown,
	 * so a re-render keeps its state and its busy confirm.
	 */
	#cancelButton(from: TicketStatus): FoxConfirm {
		const c = this.#field("move:cancelled", () => {
			const c = el("fox-confirm", {
				label: moveLabel(from, "cancelled"),
				confirm: "Confirm cancel",
				cancel: "Keep",
				variant: "danger",
			});
			c.addEventListener("fox-confirm", (e) =>
				answer(e, this.#act({ a: "move", to: "cancelled" })),
			);
			return c;
		});
		// FOX-102: past draft, its runner cleans up after it.
		if (from === "draft") c.removeAttribute("note");
		else c.setAttribute("note", CANCEL_NOTE);
		return c;
	}

	/**
	 * The answer to an art ticket's candidates (FOX-218): pick one as final or
	 * to be changed, turn all of them down, or just write. Built once per
	 * blocker, so a new round starts with nothing picked or typed.
	 */
	#pickForm(b: Blocker): HTMLElement {
		if (resourceGroups(b).length) return this.#resourceForm(b);
		return this.#field(`pick:${b.at}`, () => {
			const picks = Array.from({ length: candidateCount(b) }, (_, i) =>
				el("input", {
					type: "radio",
					name: "pick",
					value: String(i + 1),
					"data-missing": "Pick an image first",
				}),
			);
			const box = el("textarea", { name: "answer", rows: "3" });
			const attach = el("fox-attach");
			attach.pasteFrom(box);
			const button = (action: CandidateAnswer["action"], text: string) =>
				el("button", { type: "submit", value: action }, text);
			const use = button("use", "Use this one");
			use.className = "primary";
			const form = el(
				"fox-form",
				{},
				el(
					"fieldset.picks",
					{},
					el("legend", {}, "Pick one"),
					...picks.map((p) => el("label", {}, p, `Image ${p.value}`)),
				),
				el("fox-field", { label: "Your answer" }, box),
				el(
					"div.actions",
					{},
					attach,
					// First: Ctrl+Enter in the box sends what is typed, never as a final pick.
					button("answer", "Send answer"),
					use,
					button("change", "Change this one"),
					button("redraw", "None of these, redraw"),
				),
			);
			// What the box is needed for; "use" does without it.
			const missing: Partial<Record<CandidateAnswer["action"], string>> = {
				change: "Say what to change",
				redraw: "Say why none of them will do",
				answer: "Type your answer",
			};
			let action: CandidateAnswer["action"] = "answer";
			// Before the form's own check: each button needs other fields.
			form.addEventListener(
				"submit",
				(e) => {
					action = (e.submitter as HTMLButtonElement)
						.value as CandidateAnswer["action"];
					for (const p of picks)
						p.required = action === "use" || action === "change";
					box.required = action in missing;
					box.dataset.missing = missing[action] ?? "";
				},
				{ capture: true },
			);
			form.submit = async (d) => {
				const text = formText(d, "answer");
				const image = Number(d.get("pick"));
				const prompt = candidateAnswerText(
					b,
					action === "redraw" ? { action, text } : { action, image, text },
				);
				await this.#sendAnswer(prompt, attach);
			};
			return form;
		});
	}

	/**
	 * The answer to a round of several resources (FOX-292): one section each
	 * with its candidates, then what is only to compare with and a comment on
	 * the whole round, all sent at once. Built once per blocker too.
	 */
	#resourceForm(b: Blocker): HTMLElement {
		return this.#field(`pick:${b.at}`, () => {
			const images = b.images ?? [];
			const attach = el("fox-attach");
			const picks = resourceGroups(b).map((group) => {
				const start = group.first - 1;
				const pick = Object.assign(el("fox-resource-pick"), {
					group,
					images: images.slice(start, start + group.count),
				});
				attach.pasteFrom(pick.box);
				return pick;
			});
			const overall = el("textarea", {
				name: "overall",
				rows: "3",
				"data-missing": "Answer at least one resource, or write a comment",
			});
			attach.pasteFrom(overall);
			const form = el(
				"fox-form",
				{},
				...picks,
				Object.assign(el("fox-thumbs"), {
					numbered: "Comparison" as const,
					images: images.slice(candidateCount(b)),
				}),
				el("fox-field", { label: "Overall comment" }, overall),
				el(
					"div.actions",
					{},
					attach,
					el("button.primary", { type: "submit" }, "Send answers"),
				),
			);
			// Before the form's own check: what is needed follows the actions.
			form.addEventListener(
				"submit",
				() => {
					for (const p of picks) p.prepare();
					overall.required = picks.every((p) => !p.answer);
				},
				{ capture: true },
			);
			form.submit = async (d) => {
				const prompt = resourceAnswersText(
					b,
					picks.map((p) => ({ name: p.group.name, answer: p.answer })),
					formText(d, "overall"),
				);
				await this.#sendAnswer(prompt, attach);
			};
			return form;
		});
	}

	/** Unblocks with the owner's answer and its images. */
	async #sendAnswer(prompt: string, attach: FoxAttach) {
		// One that cannot be attached is said in the toast; nothing is sent.
		if (!(await attach.settled())) return;
		await this.#act({ a: "move", to: "ready", prompt, images: attach.images });
	}

	/** 解除卡點 (blocked), 驗收 (review with a delivery) or 開工 (ready). */
	#startBox(t: Ticket, list: TicketRow[] | undefined): HTMLElement | "" {
		if (t.status === "blocked") {
			if (picksCandidate(t)) return this.#pickForm(t.blocker);
			const answer = this.#field(`answer:${t.blocker?.at}`, () =>
				el(
					"textarea",
					{
						name: "answer",
						placeholder: "Your answer to the blocker (optional)",
					},
					t.refusedText,
				),
			);
			const note =
				t.refusedText &&
				el(
					"div.refused-note",
					{},
					"From the last start, which the runner refused: the session has not received it. Unblock sends what is in the box.",
				);
			const go = this.#field("unblock", () =>
				el("button.primary", { type: "submit" }, "Unblock"),
			);
			return this.#formRow("blocked", [note, answer, go], (d) =>
				this.#act({
					a: "move",
					to: "ready",
					prompt: noteOf(formText(d, "answer")),
				}),
			);
		}
		if (t.status === "review" && t.delivery) {
			// The runner it ran on finishes it (FOX-68): off while that one is.
			// One that ran nowhere: the first in the order (FOX-106).
			const home = t.ranOn ?? this.#runner.order[0] ?? "";
			const status = runnerStatus(this.#runner, home);
			const away = !status.online;
			// Busy while that runner, online, says its 驗收 still runs
			// (FOX-96): the whole merge, push and deploy, on any page. Off,
			// but not busy, while it waits for another of its repo (FOX-214).
			const accepting = !away && status.accepting?.includes(t.id) === true;
			const queued = accepting && status.acceptQueued?.includes(t.id) === true;
			const running = accepting && !queued;
			// Hard stop (FOX-75): the owner ticks or deletes them; no skip.
			const before = manualPending(t, "before").length;
			const button = el(
				"button.primary",
				{ disabled: away || before > 0 || accepting },
				"Accept (merge + deploy)",
			);
			// Before mark: a click's reply then leaves it busy (busyUntil
			// is not stacked on it).
			if (running) button.setAttribute("aria-busy", "true");
			const go = this.#mark("accept", button);
			go.onclick = () => this.#actFrom("accept", go, { a: "accept" });
			const label = runnerName(this.#runner, home);
			return this.#row("review", [
				el(
					"span.sub",
					{},
					`Handed in: ${t.delivery.branch} @ ${t.delivery.head.slice(0, 8)}`,
				),
				go,
				running && el("span.sub.accept-running", {}, "Accept is running"),
				queued &&
					el(
						"span.sub.accept-queued",
						{},
						"Queued: waiting for another Accept of this repo to finish",
					),
				before > 0 &&
					el(
						"span.sub.bad.manual-pending",
						{},
						`${plural(before, "manual step")} before accept not done yet`,
					),
				away
					? el(
							"span.sub.accept-away",
							{},
							`The ticket is on ${label}, which is offline: waiting for it`,
						)
					: "",
				conflictWarning(t),
			]);
		}
		if (t.status === "ready") {
			if (!list) return el("div.sub", {}, "Loading whether it can start…");
			const extra = this.#field("extra", () =>
				el("input", {
					name: "extra",
					placeholder: "Extra instructions (optional)",
				}),
			);
			const waiting = unmetDependencies(t, list);
			const picker = t.ranOn ? undefined : this.#runnerPicker(t);
			const go = this.#mark(
				"form:ready",
				el(
					"button.primary",
					{
						type: "submit",
						disabled: waiting.length > 0 || this.#block !== undefined,
					},
					"Start",
				),
			);
			const signed = approvalNote(t);
			return this.#formRow(
				"ready",
				[
					signed &&
						el("div.approve-note", {}, `Signed extra instructions: ${signed}`),
					extra,
					// Kept across renders: a redraw never moves the focused select.
					picker &&
						this.#field("runnerField", () =>
							el("fox-field", { label: "Start on" }, picker),
						),
					go,
					waiting.length > 0 &&
						el(
							"span.sub.bad",
							{},
							`Waiting for ${waiting.map((w) => ticketRef(w.id)).join(", ")} to be done`,
						),
					this.#blockNote(list),
					...this.#reassign(t),
				],
				(d) =>
					this.#act({
						a: "start",
						prompt: noteOf(formText(d, "extra")) ?? "Start.",
						runner: this.#pick(t),
						agent: startAgent(
							t,
							this.#runner,
							this.#d?.list ?? [],
							this.repos,
							undefined,
							this.#pick(t),
						)?.agent,
					}),
			);
		}
		return "";
	}

	/**
	 * 「改派到 X」 for a ready ticket that ran on a runner (FOX-65): off with
	 * the reason (`span.reassign-off`) unless that runner is offline and X
	 * can run it (reassignBlock, as the hub checks it).
	 */
	#reassign(t: Ticket): (HTMLElement | false)[] {
		const from = t.ranOn;
		if (!from) return [];
		// FOX-149: a runner that does not handle the repo is not offered.
		return this.#live()
			.filter(
				(id) =>
					id !== from && handlesRepo(runnerState(this.#runner, id), t.repo),
			)
			.flatMap((to) => {
				const why = reassignBlock(t, to, (id) => runnerState(this.#runner, id));
				const b = this.#mark(
					`reassign:${to}`,
					el(
						"button.reassign",
						{ type: "button", disabled: why !== undefined },
						`Reassign to ${runnerName(this.#runner, to)}`,
					),
				);
				b.onclick = () =>
					this.#actFrom(`reassign:${to}`, b, { a: "reassign", runner: to });
				return [
					b,
					why !== undefined && el("span.sub.bad.reassign-off", {}, why),
				];
			});
	}

	/** The runners not revoked, in the owner's order (then the rest). */
	#live(): RunnerId[] {
		const r = this.#runner;
		return runnersInOrder(r.runners, r.order).map((x) => x.id);
	}

	/** 「保留名額至 HH:MM」 under the blocker while it holds its place (FOX-73). */
	#holdNote(t: Ticket): HTMLElement | "" {
		const text = holdText(t);
		return text && el("div.sub.hold", {}, text);
	}

	/** 「Waiting for e2e tests (Lab offline)」 while the ticket gave up its slot for a test job (FOX-161). */
	#waitTestNote(t: Ticket): HTMLElement | "" {
		const text = waitTestText(t, (id) => runnerName(this.#runner, id));
		return text && el("div.sub.wait-test", {}, text);
	}

	/** Why and when its session stopped, with a link to its chat (FOX-357). */
	#stopNote(t: Ticket): HTMLElement | undefined {
		const s = t.sessionStop;
		return (
			s &&
			el(
				"div.session-stop",
				{},
				stoppedTag(t),
				` ${dateTimeText(s.at)} · `,
				el("a", { href: sessionHref(s.sessionId) }, "Open the chat"),
				el("div.stop-reason", {}, s.reason),
			)
		);
	}

	/** What keeps the ticket waiting (#54, FOX-178), and for a full runner what runs there (links). */
	#blockNote(list: TicketRow[]): HTMLElement | false {
		if (!this.#reasons.length) return false;
		return el(
			"span.start-block",
			{},
			...this.#reasons.flatMap(({ text, full }) => [
				el("span.sub.bad", {}, text),
				full && this.#runningOn(full, list),
			]),
		);
	}

	/** 「Lab runs: …」 with a link per ticket. */
	#runningOn(
		b: NonNullable<WaitReason["full"]>,
		list: TicketRow[],
	): HTMLElement {
		const running = b.running.map((id) => {
			const r = list.find((x) => x.id === id);
			return el(
				"a.link",
				{ href: ticketHref(id) },
				`${ticketRef(id)} ${r?.title ?? ""}${b.held.includes(id) ? " (held)" : ""}`,
			);
		});
		return el(
			"span.sub.running-on",
			{},
			`${runnerName(this.#runner, b.runner)} runs: `,
			...running.flatMap((a, i) => (i ? [", ", a] : [a])),
		);
	}

	/** A kept `div.wt-row` for `key` holding `children`. */
	#row(key: string, children: Parameters<typeof reconcile>[1]) {
		return this.#kept(`row:${key}`, "div.wt-row", children);
	}

	/**
	 * A kept `#row` inside a kept <fox-form> that calls `submit`; its
	 * request is noted under `form:<key>` (a submit button rebuilt meanwhile
	 * takes `#mark` with it).
	 */
	#formRow(
		key: string,
		children: Parameters<typeof reconcile>[1],
		submit: FormSubmit,
	) {
		const row = this.#row(key, children);
		const form = this.#field(`form:${key}`, () => el("fox-form", {}, row));
		form.submit = (d) => {
			const r = submit(d);
			return r instanceof Promise
				? this.#busy.track(this.#key(`form:${key}`), r)
				: r;
		};
		return form;
	}

	/**
	 * One card of the detail (FOX-110): a kept `section.ticket-card.card-<key>`
	 * (prefixed: `.ticket .actions` and `.log` style what is inside) with its
	 * title bar (an h3) and `children`.
	 */
	#card(key: string, title: string, children: Parameters<typeof reconcile>[1]) {
		return this.#kept(`card:${key}`, `section.ticket-card.card-${key}`, [
			el("h3", {}, title),
			...children,
		]);
	}

	/** A kept `spec` element for `key`, so a field inside keeps its focus. */
	#kept(
		key: string,
		spec: `${"div" | "section"}.${string}`,
		children: Parameters<typeof reconcile>[1],
	) {
		const box = this.#field(key, () => el(spec));
		reconcile(box, children);
		return box;
	}

	/** Priority is not part of the spec: changeable in any status, no signing. */
	#priorityRow(t: Ticket): HTMLElement {
		const p = priorityOf(t);
		const sel = this.#field("priority", () => {
			const s = prioritySelect(p);
			s.onchange = () =>
				this.#act({ a: "priority", priority: s.value as Priority });
			return s;
		});
		if (document.activeElement !== sel) sel.value = p;
		return this.#field("priorityRow", () =>
			el("label.priority", {}, "Priority ", sel),
		);
	}

	/** What the ticket may use (FOX-196): like priority, any status, no signing. */
	#bookingRow(t: Ticket): HTMLElement {
		const input = this.#field("booking", () =>
			el("input", {
				type: "number",
				name: "booking",
				min: "0.01",
				max: String(USD_MAX),
				step: "any",
				placeholder: "from history",
			}),
		);
		const field = this.#field("bookingField", () =>
			el(
				"fox-field",
				{ label: "Booking in USD (empty = from history)" },
				input,
			),
		);
		const save = this.#field("bookingSave", () =>
			el("button", { type: "submit" }, "Save booking"),
		);
		const editor = this.#formRow("booking", [field, save], (d) => {
			const text = formText(d, "booking").trim();
			return this.#act({ a: "booking", usd: text ? Number(text) : null });
		});
		// The hub's, unless the owner typed a change.
		const now = t.booking ? String(t.booking.usd) : "";
		if (input.value === this.#bookingShown) input.value = now;
		this.#bookingShown = now;
		return this.#kept("bookingBox", "div.booking", [
			el("div", {}, bookingText(t)),
			editor,
		]);
	}

	/**
	 * Prerequisites: each one's status (a link to it), cancelled ones called
	 * out, and an editor that works in any status (no signing, like priority).
	 */
	#dependsRow(t: Ticket, list: TicketRow[] | undefined): HTMLElement {
		const deps = list ? dependencies(t, list) : [];
		const input = this.#field("depends", () =>
			el("input", {
				name: "depends",
				value: depsField(t),
				placeholder: "Ticket ids, e.g. FOX-7, FOX-8 (empty = none)",
			}),
		);
		const field = this.#field("dependsField", () =>
			el("fox-field", { label: "Depends on" }, input),
		);
		const save = this.#field("dependsSave", () =>
			el("button", { type: "submit" }, "Update"),
		);
		const editor = this.#formRow("depends", [field, save], (d) =>
			this.#act({ a: "depends", dependsOn: idsOf(formText(d, "depends")) }),
		);
		// What the hub has now, unless the owner is typing a change.
		const now = depsField(t);
		if (this.#dependsShown !== now && document.activeElement !== input) {
			input.value = now;
			this.#dependsShown = now;
		}
		const box = this.#field("dependsBox", () => el("div.depends"));
		reconcile(box, [
			!list &&
				!!t.dependsOn?.length &&
				el("div.sub", {}, "Loading prerequisites…"),
			deps.length > 0 &&
				el(
					"div",
					{},
					"Depends on: ",
					...deps.flatMap((d, i) => [
						i ? ", " : "",
						el("a.link", { href: ticketHref(d.id) }, depLabel(d)),
					]),
				),
			...cancelledDeps(deps).map((m) => el("div.sub.bad", {}, m)),
			editor,
		]);
		return box;
	}

	/** Decisions stand unless overruled; overruling says what to do instead. */
	#overrule(did: string): HTMLElement {
		const note = this.#field(`note:${did}`, () =>
			el("input", {
				name: "note",
				required: true,
				"data-missing": "Say what it should be instead to override",
				placeholder: "What instead (needed to override)",
			}),
		);
		const go = this.#field(`overrule:${did}`, () =>
			el("button", { type: "submit" }, "Override"),
		);
		return this.#formRow(`overrule:${did}`, [note, go], (d) =>
			this.#act({
				a: "overrule",
				decision: did,
				note: formText(d, "note").trim(),
			}),
		);
	}
}

/**
 * 「會衝突」 on a review ticket: 驗收 merging its hand-in into the base now
 * would conflict on these files (the runner's trial merge, #34).
 */
function conflictWarning(t: Ticket): HTMLElement | "" {
	const files = mergeConflicts(t);
	const m = t.mergeCheck;
	if (!files || !m) return "";
	return el(
		"div.merge-conflict",
		{},
		el(
			"strong",
			{},
			`Conflicts: merging into ${m.base} (${m.baseHead.slice(0, 8)}, checked ${dateTimeText(m.at)}) conflicts in: `,
		),
		el("ul", {}, ...files.map((f) => el("li", {}, f))),
	);
}

customElements.define("fox-ticket-detail", FoxTicketDetail);

declare global {
	interface HTMLElementTagNameMap {
		"fox-ticket-detail": FoxTicketDetail;
	}
	interface HTMLElementEventMap {
		"fox-ticket-action": CustomEvent<TicketActionDetail>;
		"fox-ticket-edit": CustomEvent<number>;
		"fox-ticket-back": CustomEvent<null>;
		/** Text to copy; the tab says in its toast that it did. */
		"fox-copy": CustomEvent<string>;
		"fox-open-session": CustomEvent<string>;
	}
}
