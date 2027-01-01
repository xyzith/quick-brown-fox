import type {
	Repo,
	RunnerId,
	RunnerStandby,
	Ticket,
} from "../../../shared/src/index.ts";
import {
	dependencies,
	dependsOf,
	durationText,
	firstHoldEnd,
	followupViews,
	manualLeft,
	mergeConflicts,
	needsAttention,
	pendingOn,
	priorityOf,
	runnersInOrder,
	runningOn,
	ticketRef,
	unmetDependencies,
} from "../../../shared/src/index.ts";
import { el, reconcile } from "./dom.ts";
import "./multi-select.ts";
import "./tag.ts";
import { plural } from "./plural.ts";
import type { Store } from "./repos.ts";
import { followupsHref } from "./router.ts";
import {
	applyFilter,
	FILTER_STATUSES,
	type FilterStatus,
	loadFilter,
	repoOptions,
	saveFilter,
	type TicketFilter,
} from "./ticket-filter.ts";
import {
	cancelledDeps,
	conflictBadge,
	depsText,
	emit,
	holdText,
	kindTag,
	MANUAL_LABEL,
	NO_BOARD,
	prioIcon,
	quotaPaused,
	type RunnerBoard,
	repoHue,
	repoTag,
	rerunWhile,
	runnerName,
	runnerStatus,
	STATUS,
	statusTag,
	stoppedTag,
	waitTestText,
} from "./ticket-util.ts";

/**
 * <fox-ticket-list>: the 工單 tab's left column. The stale-page button,
 * ＋ 新工單, one line per runner (its auto-start is switched on its Runner
 * tab card since FOX-105), the status /
 * repo filter (saved in `store`), the search box (not saved) and one row per ticket it lets through.
 * `<fox-tickets>` sets `tickets`, `active`, `stale` and `runner`; it fires
 * `fox-ticket-open` (a ticket id) and `fox-ticket-new`.
 *
 * Rows are keyed by ticket id and the filter controls are built once, so an
 * update from the hub never detaches what has the focus.
 */
export class FoxTicketList extends HTMLElement {
	store!: Store;
	/** The hub's repo list (FoxApp → FoxTickets). */
	repos: readonly Repo[] = [];
	#built = false;
	#tickets: Ticket[] = [];
	#active?: number;
	#stale = false;
	#runner: RunnerBoard = NO_BOARD;
	/** Each runner's standby as last received, and when (performance.now()). */
	readonly #standby = new Map<RunnerId, { s: RunnerStandby; at: number }>();
	/** Re-renders the runner lines every RERUN_MS while one is on standby (FOX-81). */
	#standbyRerun?: ReturnType<typeof setInterval>;
	/** Re-renders every RERUN_MS while a ticket holds a place (FOX-73: its 保留名額 ends by time). */
	#rerun?: ReturnType<typeof setInterval>;
	#filter?: TicketFilter;
	readonly #rows = new Map<number, { key: string; b: HTMLButtonElement }>();
	readonly #staleButton = Object.assign(
		el(
			"button.primary.stale",
			{},
			"Quick Brown Fox was updated: click to reload",
		),
		{ onclick: () => location.reload() },
	);
	readonly #newButton = Object.assign(
		el("button.primary", {}, "+ New ticket"),
		{
			onclick: () => emit(this, "fox-ticket-new", null),
		},
	);
	/** The way to the follow-ups of all tickets, with how many are worth attention (FOX-362). */
	readonly #followupCount = el("span.count");
	readonly #followups = el(
		"a.followups-entry",
		{ href: followupsHref },
		"Follow-ups ",
		this.#followupCount,
	);
	/** One line per runner (not revoked), in the owner's order (FOX-106). */
	readonly #linesBox = el("div.runner-lines");
	readonly #lines = new Map<RunnerId, HTMLDivElement>();
	readonly #filterRow = el("div.ticket-filter");
	readonly #statuses = el("fox-multi-select");
	readonly #repo = el("select");
	readonly #search = el("input", {
		type: "search",
		"aria-label": "Search tickets",
		placeholder: "Search title, story or commit hash",
	});
	readonly #filtered = el("p.sub.filtered");

	connectedCallback() {
		// Back in the page: a standby count needs its re-run again.
		if (this.#built) return this.#renderRunner();
		this.#built = true;
		this.classList.add("sessions");
		this.#filter = loadFilter(this.store);
		this.#statuses.label = "Filter by status";
		this.#statuses.options = FILTER_STATUSES.map((s) => ({
			value: s,
			label: s === "manual" ? MANUAL_LABEL : STATUS[s],
		}));
		this.#statuses.addEventListener("fox-multi-change", (e) =>
			this.#setFilter({
				...this.#f,
				statuses: e.detail as FilterStatus[],
			}),
		);
		this.#repo.onchange = () =>
			this.#setFilter({ ...this.#f, repo: this.#repo.value });
		this.#search.oninput = () => this.#render();
		this.#filterRow.append(
			this.#search,
			this.#statuses,
			el("label", {}, "Repo ", this.#repo),
		);
		this.#render();
	}

	disconnectedCallback() {
		clearInterval(this.#standbyRerun);
		this.#standbyRerun = undefined;
		clearInterval(this.#rerun);
		this.#rerun = undefined;
	}

	set tickets(list: Ticket[]) {
		this.#tickets = list;
		this.#render();
	}
	set active(id: number | undefined) {
		this.#active = id;
		this.#render();
	}
	set stale(on: boolean) {
		this.#stale = on;
		this.#render();
	}
	set runner(r: RunnerBoard) {
		this.#runner = r;
		// The rows name runners and fade with them, so a change must reach them.
		this.#render();
	}

	get #f(): TicketFilter {
		this.#filter ??= loadFilter(this.store);
		return this.#filter;
	}

	#setFilter(next: TicketFilter) {
		this.#filter = next;
		saveFilter(this.store, next);
		this.#render();
	}

	#render() {
		if (!this.#built) return;
		const { shown, hidden, repo } = applyFilter(
			this.#tickets,
			this.#f,
			this.repos,
			this.#search.value,
		);
		this.#statuses.value = this.#f.statuses;
		const opts = [
			{ value: "", name: "All repos" },
			...repoOptions(this.#tickets, this.repos),
		];
		const optKey = opts.map((o) => `${o.value}\n${o.name}`).join("\n\n");
		if (this.#repo.dataset.opts !== optKey) {
			this.#repo.dataset.opts = optKey;
			this.#repo.replaceChildren(
				...opts.map((o) => el("option", { value: o.value }, o.name)),
			);
		}
		this.#repo.value = repo;
		this.#filtered.textContent = `${hidden} more filtered out`;
		const live = new Set(shown.map((t) => t.id));
		for (const id of this.#rows.keys())
			if (!live.has(id)) this.#rows.delete(id);
		this.#renderRunner();
		this.#followupCount.textContent = String(
			followupViews(this.#tickets).filter(needsAttention).length,
		);
		reconcile(this, [
			this.#stale && this.#staleButton,
			this.#newButton,
			this.#followups,
			this.#linesBox,
			this.#filterRow,
			...shown.map((t) => this.#row(t)),
			hidden > 0 && this.#filtered,
		]);
		this.#rerun = rerunWhile(
			this.#rerun,
			this.isConnected && firstHoldEnd(this.#tickets) !== undefined,
			() => this.#render(),
		);
	}

	/** Its runner is offline while it runs or waits to go on there (FOX-262). */
	#away(t: Ticket): boolean {
		return (
			(t.status === "running" || t.status === "ready") &&
			this.#runner.runners.some((r) => r.id === t.ranOn && !r.online)
		);
	}

	/** A ticket's row; rebuilt inside the same button only when what it shows changed. */
	#row(t: Ticket): HTMLButtonElement {
		const overruled = t.decisions.filter(
			(d) => d.review === "overruled",
		).length;
		const deps = dependencies(t, this.#tickets);
		const sub = [
			t.status === "running" && t.ranOn
				? `on ${runnerName(this.#runner, t.ranOn)}`
				: "",
			t.weight === "heavy" ? "Heavy" : "",
			t.status !== "done" &&
			t.status !== "cancelled" &&
			unmetDependencies(t, this.#tickets).length
				? "Waiting on prerequisites"
				: "",
			holdText(t),
			waitTestText(t, (id) => runnerName(this.#runner, id)),
			t.decisions.length
				? `${plural(t.decisions.length, "decision")}${overruled ? ` (${overruled} overruled)` : ""}`
				: "",
		]
			.filter(Boolean)
			.join(" · ");
		const depText = dependsOf(t).length ? depsText(deps) : "";
		const cancelled = cancelledDeps(deps);
		// 待人工 N: a done ticket's manual steps for after 驗收, not ticked yet.
		const after = manualLeft(t);
		const key = JSON.stringify([
			after,
			t.title,
			t.kind,
			t.repo,
			repoHue(t.repo, this.repos),
			priorityOf(t),
			t.status,
			sub,
			depText,
			cancelled,
			Boolean(mergeConflicts(t)),
			Boolean(t.sessionStop),
		]);
		let r = this.#rows.get(t.id);
		if (!r) {
			const b = el("button.session.row");
			b.dataset.ticket = String(t.id);
			b.onclick = () => emit(this, "fox-ticket-open", t.id);
			r = { key: "", b };
			this.#rows.set(t.id, r);
		}
		r.b.classList.toggle("active", this.#active === t.id);
		r.b.classList.toggle("away", this.#away(t));
		if (r.key !== key) {
			r.key = key;
			r.b.replaceChildren(
				el(
					"span.title",
					{},
					prioIcon(t),
					`${ticketRef(t.id)} ${t.title}`,
					kindTag(t),
					conflictBadge(t),
					after
						? el(
								"span.manual-pending",
								{},
								`${plural(after, "manual step")} left`,
							)
						: "",
				),
				el(
					"span.sub",
					{},
					repoTag(t.repo, this.repos),
					" ",
					statusTag(t),
					t.sessionStop ? " " : "",
					stoppedTag(t),
					sub && ` ${sub}`,
				),
				depText ? el("span.sub.depends", {}, depText) : "",
				...cancelled.map((m) => el("span.sub.bad", {}, m)),
			);
		}
		return r.b;
	}

	/**
	 * 「 · running N/M」: tickets running on that runner and its limit (#54),
	 * then 「 · K pending」 when K of its tickets hold no slot (FOX-170).
	 */
	#running(id: RunnerId): string {
		const limit = runnerStatus(this.#runner, id).limit;
		const pending = pendingOn(this.#tickets, id).length;
		return ` · running ${runningOn(this.#tickets, id).length}/${limit}${pending ? ` · ${pending} pending` : ""}`;
	}

	/**
	 * One line per runner (FOX-59: all alike): online, auto-start (switched on
	 * the Runner tab's card, FOX-105), 執行中 N／M, quota pause, standby and environment problems.
	 * Every runner that is not revoked, in the owner's order.
	 */
	#renderRunner() {
		if (!this.#built) return;
		const r = this.#runner;
		const ids = runnersInOrder(r.runners, r.order).map((x) => x.id);
		for (const id of this.#lines.keys())
			if (!ids.includes(id)) this.#lines.delete(id);
		let standby = false;
		for (const id of ids) standby = this.#renderLine(id) || standby;
		reconcile(
			this.#linesBox,
			ids.map((id) => this.#lines.get(id) as HTMLDivElement),
		);
		this.#standbyRerun = rerunWhile(
			this.#standbyRerun,
			this.isConnected && standby,
			() => this.#renderRunner(),
		);
	}

	/** Renders a runner's line; true while it shows a standby. */
	#renderLine(id: RunnerId): boolean {
		let line = this.#lines.get(id);
		if (!line) {
			line = el("div.autostart", { "data-runner": id });
			this.#lines.set(id, line);
		}
		const r = runnerStatus(this.#runner, id);
		const who = r.name;
		const cls = "autostart";
		if (!r.online || r.autoStart === undefined) {
			line.className = `${cls} sub`;
			reconcile(line, [`${who}: offline${this.#running(id)}`]);
			return false;
		}
		const on = r.autoStart;
		line.className = cls;
		const standby = this.#standbyText(id, r.standby);
		reconcile(line, [
			el(
				"span.sub",
				{},
				`${who}: ${standby ?? `online · auto-start ${on ? "on" : "paused"}`}${this.#running(id)}`,
			),
			quotaPaused(r.quota),
			r.env?.claude &&
				el("span.sub.bad", {}, `${who}: incomplete setup (${r.env.claude})`),
			r.env?.sandbox &&
				el("span.sub.bad", {}, `${who}: takes no tickets (${r.env.sandbox})`),
			...Object.entries(r.env?.repos ?? {}).map(([name, why]) =>
				el("span.sub.bad", {}, `${who}: ${name} unavailable (${why})`),
			),
			r.env?.migration &&
				el("span.sub.bad", {}, `${who}: migration ${r.env.migration} failed`),
		]);
		return standby !== undefined;
	}

	/**
	 * 「待命（Lab 離線 12m，滿 30m 接手）」 while a runner waits for one
	 * before it in the order (FOX-56), counted on from when the frame came
	 * (never this device's clock against the hub's); undefined once the
	 * grace is over. Shows a new minute or the end up to RERUN_MS late
	 * (`#standbyRerun`, FOX-81).
	 */
	#standbyText(id: RunnerId, s: RunnerStandby | undefined): string | undefined {
		if (!s) {
			this.#standby.delete(id);
			return undefined;
		}
		// Each runner frame brings a new object: count from its arrival.
		const seen = this.#standby.get(id);
		const at = seen?.s === s ? seen.at : performance.now();
		this.#standby.set(id, { s, at });
		const off = s.offMs + performance.now() - at;
		if (off >= s.graceMs) return undefined;
		// Floored: 29m59s stays short of the 30m grace.
		const gone = durationText(off, { minutes: "floor" });
		const grace = durationText(s.graceMs, { minutes: "floor" });
		return `standby (${runnerName(this.#runner, s.for)} offline ${gone}, takes over at ${grace})`;
	}
}

customElements.define("fox-ticket-list", FoxTicketList);

declare global {
	interface HTMLElementTagNameMap {
		"fox-ticket-list": FoxTicketList;
	}
	interface HTMLElementEventMap {
		"fox-ticket-open": CustomEvent<number>;
		"fox-ticket-new": CustomEvent<null>;
	}
}
