import {
	dateTimeText,
	type PlanningState,
	planningLabel,
	type Repo,
	type RunnerId,
	type SessionInfo,
} from "../../../shared/src/index.ts";
import { backgroundLabel } from "./activity.ts";
import "./confirm.ts";
import type { FoxConfirm } from "./confirm.ts";
import { answer, el, reconcile, request, setText, showText } from "./dom.ts";
import type { FoxMultiSelect } from "./multi-select.ts";
import "./multi-select.ts";
import type { Store } from "./repos.ts";
import "./tag.ts";
import { plural } from "./plural.ts";
import {
	type Group,
	isLive,
	KIND_LABELS,
	layoutSessions,
	loadSessionFilter,
	type Section,
	type SectionKey,
	type SessionFilter,
	STATE_CHOICES,
	type StateChoice,
	saveSessionFilter,
} from "./session-filter.ts";
import type { FoxTag, TagTone } from "./tag.ts";
import { repoOptions } from "./ticket-filter.ts";
import { emit } from "./ticket-util.ts";
import {
	type SessionState,
	STATE_LABELS,
	sessionState,
	type Unread,
} from "./unread.ts";
import { roleMark } from "./view.ts";

const SECTION_TITLES: Record<SectionKey, string> = {
	marked: "Marked",
	active: "Active",
	ended: "Ended",
	archived: "Archived",
};

/** A manager row's 「N 等回答・N 跑中・N 未讀」 over its workers; zeros left out. */
function workerSummary(
	workers: SessionInfo[],
	unread: (s: SessionInfo) => Unread,
): string {
	const count = (f: (s: SessionInfo) => unknown) => workers.filter(f).length;
	return [
		[count((w) => sessionState(w) === "waiting"), "waiting"],
		[count((w) => sessionState(w) === "busy"), "running"],
		[count(unread), "unread"],
	]
		.filter(([n]) => n)
		.map(([n, what]) => `${n} ${what}`)
		.join(" · ");
}

const heads = (sec: Section) => sec.groups.map((g) => g.head.sessionId);

/** A <select> under its label; `getByLabel(text)` finds it. */
function picker(text: string, onchange: (v: string) => void) {
	const select = el("select");
	select.onchange = () => onchange(select.value);
	return { label: el("label", {}, text, select), select };
}

/** Puts `[value, label]` options into `select` only when they changed. */
function setOptions(
	select: HTMLSelectElement,
	opts: readonly (readonly [string, string])[],
	value: string,
) {
	const key = JSON.stringify(opts);
	if (select.dataset.opts !== key) {
		select.dataset.opts = key;
		select.replaceChildren(
			...opts.map(([v, t]) => el("option", { value: v }, t)),
		);
	}
	select.value = opts.some(([v]) => v === value) ? value : "";
}

interface SectionNode {
	root: HTMLElement;
	heading: HTMLElement;
	/** 已結束 only: 全部封存… → 確認封存 N 個／取消 (FOX-91). */
	bulk?: FoxConfirm;
}

/**
 * <fox-session-list>: the 對話 tab's session list (FOX-16). The filters
 * (repo, 類型 selects and the 狀態 multi-select; kept in localStorage), the Marked section
 * no filter touches (FOX-283), the 進行中 / 已結束 sections
 * (or 已封存), each group's ended workers folded into one line, and
 * 全部封存… with its second step. <fox-chat> calls `update`; a row click
 * fires `fox-session-pick`, a confirmed 全部封存 `fox-session-archive-all`
 * with the top-level ids of every ended group shown. Rows, sections and
 * the filter controls are kept nodes, so a refresh never moves the focus.
 */
/** Each session state's <fox-tag> colour: a turn running, a question waiting, the rest gray. */
const STATE_TONE: Record<SessionState, TagTone> = {
	setup: "muted",
	waiting: "ask",
	busy: "run",
	stopped: "bad",
	idle: "muted",
	ended: "muted",
};
/** FOX-184: open questions wait for the owner, a draft with none is done. */
const planTone = (p: PlanningState): TagTone =>
	p === "ready" ? "good" : "ask";
/** A session state's <fox-tag> (rows update theirs in place). */
export const stateTag = (st: SessionState) =>
	el("fox-tag", { tone: STATE_TONE[st] }, STATE_LABELS[st]);
/** Which runner a session is on (FOX-44): gray with a faint border, hidden while empty. */
export const runnerTag = () =>
	el("fox-tag.on-runner", { tone: "muted", faint: true });

export class FoxSessionList extends HTMLElement {
	store!: Store;
	/** The hub's repo list (FoxApp → FoxChat). */
	repos: readonly Repo[] = [];
	/** A runner's name for the row tags (FOX-106; `<fox-chat>` sets it). */
	runnerName: (id: RunnerId) => string = (id) => id;
	/** FOX-184: what each planning session's drafts wait for (`<fox-chat>` sets it). */
	planning: Readonly<Record<string, PlanningState>> = {};
	#built = false;
	#filter?: SessionFilter;
	#sessions: SessionInfo[] = [];
	#selected?: string;
	#unread: (s: SessionInfo) => Unread = () => undefined;
	/** Groups (by top-level id) whose ended workers are shown. */
	#unfolded = new Set<string>();
	#rows = new Map<string, HTMLButtonElement>();
	#folds = new Map<string, HTMLButtonElement>();
	#sections = new Map<SectionKey, SectionNode>();
	// Built in connectedCallback, like every element's skeleton.
	#repo!: ReturnType<typeof picker>;
	#kind!: ReturnType<typeof picker>;
	#state!: FoxMultiSelect;
	#body!: HTMLElement;
	#empty!: HTMLElement;

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.#repo = picker("repo", (v) => this.#setFilter({ repo: v }));
		this.#kind = picker("Kind", (v) =>
			this.#setFilter({ kind: v as SessionFilter["kind"] }),
		);
		this.#state = el("fox-multi-select");
		this.#state.label = "State";
		this.#state.options = STATE_CHOICES;
		this.#state.addEventListener("fox-multi-change", (e) =>
			this.#setFilter({ state: e.detail as StateChoice[] }),
		);
		this.#body = el("div.session-sections");
		this.#empty = el("p.sub.empty", {}, "No matching chats");
		this.replaceChildren(
			el(
				"div.session-filters",
				{},
				this.#repo.label,
				this.#kind.label,
				// A plain text beside it, as since FOX-52 (a <label> would also work now:
				// the host is labelable, and its tags' remove buttons sit in the <fox-tag>s'
				// shadow roots, so the host is the label's first labelable descendant).
				el("div.state-filter", {}, el("span", {}, "State"), this.#state),
			),
			this.#body,
		);
		this.#render();
	}

	update(
		sessions: SessionInfo[],
		selected: string | undefined,
		unread: (s: SessionInfo) => Unread,
	) {
		this.#sessions = sessions;
		this.#selected = selected;
		this.#unread = unread;
		this.#render();
	}

	#setFilter(patch: Partial<SessionFilter>) {
		this.#filter = { ...this.#currentFilter(), ...patch };
		saveSessionFilter(this.store, this.#filter);
		this.#sections.get("ended")?.bulk?.reset();
		this.#render();
	}

	#currentFilter(): SessionFilter {
		this.#filter ??= loadSessionFilter(this.store);
		return this.#filter;
	}

	#render() {
		if (!this.#built) return;
		// Rows move with their activity; a focused one gets its focus back.
		const focused = document.activeElement;
		this.#layout();
		if (
			focused instanceof HTMLElement &&
			focused !== document.activeElement &&
			this.#body.contains(focused)
		)
			focused.focus({ preventScroll: true });
	}

	#layout() {
		const f = this.#currentFilter();
		const repos: [string, string][] = repoOptions(
			this.#sessions,
			this.repos,
			"path",
		).map((o) => [o.value, o.name]);
		// A saved repo no session has now still filters: show it.
		if (f.repo && !repos.some(([p]) => p === f.repo))
			repos.push([f.repo, f.repo]);
		setOptions(this.#repo.select, [["", "All"], ...repos], f.repo);
		setOptions(
			this.#kind.select,
			[["", "All"], ...Object.entries(KIND_LABELS)],
			f.kind,
		);
		this.#state.value = f.state;
		const sections = layoutSessions(this.#sessions, f);
		const usedRows = new Set<HTMLButtonElement>();
		const usedFolds = new Set<HTMLButtonElement>();
		const nodes = sections.map((sec) => {
			const n = this.#section(sec);
			const kids: HTMLElement[] = [];
			for (const g of sec.groups)
				kids.push(...this.#group(g, usedRows, usedFolds));
			reconcile(n.root, [n.heading, ...kids]);
			return n.root;
		});
		for (const [id, b] of this.#rows)
			if (!usedRows.has(b)) this.#rows.delete(id);
		for (const [id, b] of this.#folds)
			if (!usedFolds.has(b)) {
				this.#folds.delete(id);
				this.#unfolded.delete(id);
			}
		for (const key of this.#sections.keys())
			if (!sections.some((s) => s.key === key)) this.#sections.delete(key);
		reconcile(this.#body, nodes.length ? nodes : [this.#empty]);
	}

	#section(sec: Section): SectionNode {
		let n = this.#sections.get(sec.key);
		if (!n) {
			const heading = el("div.section-head", {}, el("h3"));
			n = {
				root: el("section.session-section", { "data-section": sec.key }),
				heading,
			};
			if (sec.key === "ended") {
				const bulk = el("fox-confirm.bulk", {
					label: "Archive all…",
					cancel: "Cancel",
					variant: "danger",
					small: true,
				});
				bulk.addEventListener("fox-confirm", (e) =>
					answer(
						e,
						request(this, "fox-session-archive-all", this.#endedHeads()),
					),
				);
				n.bulk = bulk;
				heading.append(bulk);
			}
			this.#sections.set(sec.key, n);
		}
		setText(
			n.heading.firstElementChild as HTMLElement,
			`${SECTION_TITLES[sec.key]} (${sec.count})`,
		);
		n.bulk?.setAttribute("confirm", `Archive ${this.#archivedBy(heads(sec))}`);
		return n;
	}

	/** Top-level ids of the 已結束 section as shown (each archives its workers). */
	#endedHeads(): string[] {
		const sec = layoutSessions(this.#sessions, this.#currentFilter()).find(
			(s) => s.key === "ended",
		);
		return sec ? heads(sec) : [];
	}

	/** How many sessions archiving `heads` hides: each with all its workers not archived yet, shown or not. */
	#archivedBy(heads: string[]): number {
		const set = new Set(heads);
		return (
			heads.length +
			this.#sessions.filter((s) => !s.archived && s.parent && set.has(s.parent))
				.length
		);
	}

	/** The group's rows: its head, live workers, then the fold line and (unfolded) ended ones. */
	#group(
		g: Group,
		usedRows: Set<HTMLButtonElement>,
		usedFolds: Set<HTMLButtonElement>,
	): HTMLElement[] {
		const row = (s: SessionInfo, worker: boolean, workers: SessionInfo[]) => {
			const b = this.#row(s, worker, workers);
			usedRows.add(b);
			return b;
		};
		const out: HTMLElement[] = [row(g.head, false, g.workers)];
		const done: SessionInfo[] = [];
		for (const w of g.workers)
			if (isLive(w)) out.push(row(w, true, []));
			else done.push(w);
		if (!done.length) return out;
		const id = g.head.sessionId;
		let fold = this.#folds.get(id);
		if (!fold) {
			fold = el("button.more-workers.small");
			fold.onclick = () => {
				if (!this.#unfolded.delete(id)) this.#unfolded.add(id);
				this.#render();
			};
			this.#folds.set(id, fold);
		}
		usedFolds.add(fold);
		const open = this.#unfolded.has(id);
		setText(
			fold,
			`${open ? "Hide" : "Show"} ${plural(done.length, "ended worker")}`,
		);
		out.push(...(open ? done.map((w) => row(w, true, [])) : []), fold);
		return out;
	}

	/** Keyed rows: a list refresh never replaces a row that may hold the focus. */
	#row(s: SessionInfo, worker: boolean, workers: SessionInfo[]) {
		let b = this.#rows.get(s.sessionId);
		if (!b) {
			b = el(
				"button.session.row",
				{ "data-session": s.sessionId },
				el("span.title"),
				el(
					"span.sub",
					{},
					runnerTag(),
					el("span.when"),
					stateTag(sessionState(s)),
					el("span.bg-tasks"),
					el("span.wt"),
				),
				el("span.summary"),
			);
			const id = s.sessionId;
			b.onclick = () => emit(this, "fox-session-pick", id);
			this.#rows.set(id, b);
		}
		const unread = this.#unread(s);
		b.className = `session row${s.sessionId === this.#selected ? " active" : ""}${worker ? " worker" : ""}${unread ? ` unread-${unread}` : ""}`;
		const [title, sub, summary] = b.children;
		setText(title, `${roleMark(s, worker)}${s.title || "(untitled)"}`);
		const [runner, when, tag, bg, wt] = sub.children;
		setText(runner, s.runner ? this.runnerName(s.runner) : "");
		const st = sessionState(s);
		setText(when, `${dateTimeText(s.lastActivity)} · `);
		// FOX-184: an idle planner says whether its drafts still have open questions.
		const plan = st === "idle" ? this.planning[s.sessionId] : undefined;
		(tag as FoxTag).tone = plan ? planTone(plan) : STATE_TONE[st];
		setText(tag, plan ? planningLabel(plan) : STATE_LABELS[st]);
		showText(bg, backgroundLabel(s.backgroundTasks));
		// A ticket session's title says which ticket; its branch says nothing more.
		setText(
			wt,
			s.worktree && !s.ticket
				? ` · ${s.worktree.branch}${s.worktree.removed ? " (removed)" : ""}`
				: "",
		);
		const text = workerSummary(workers, this.#unread);
		showText(summary, text);
		return b;
	}
}

customElements.define("fox-session-list", FoxSessionList);

declare global {
	interface HTMLElementTagNameMap {
		"fox-session-list": FoxSessionList;
	}
	interface HTMLElementEventMap {
		/** A row was clicked: its session id. */
		"fox-session-pick": CustomEvent<string>;
		/** 全部封存 confirmed: the top-level ids of the ended groups shown. */
		"fox-session-archive-all": CustomEvent<string[]>;
	}
}
