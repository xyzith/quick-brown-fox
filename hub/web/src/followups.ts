import type {
	FollowupStatus,
	FollowupView,
	Repo,
} from "../../../shared/src/index.ts";
import {
	FOLLOWUP_STATUSES,
	followupMatches,
	isUngraded,
	needsAttention,
	RECURRING_TICKETS,
} from "../../../shared/src/index.ts";
import { backButton } from "./back-button.ts";
import { BusyKeys, el, reconcile, request, setText } from "./dom.ts";
import "./followup.ts";
import { FOLLOWUP_STATUS, type FoxFollowup } from "./followup.ts";
import type { KeywordStore } from "./keyword-store.ts";
import { emit, repoTag } from "./ticket-util.ts";

type Show = "attention" | "ungraded" | "all" | FollowupStatus;

const SHOW: [Show, string][] = [
	["attention", "Worth attention"],
	["ungraded", "Ungraded"],
	...FOLLOWUP_STATUSES.map((s): [Show, string] => [s, FOLLOWUP_STATUS[s]]),
	["all", "All"],
];

const shows = (v: FollowupView, show: Show): boolean =>
	show === "all" ||
	(show === "attention"
		? needsAttention(v)
		: show === "ungraded"
			? isUngraded(v)
			: v.status === show);

/** One repo's part of the list. */
interface Group {
	box: HTMLElement;
	ungraded: HTMLElement;
	triage: HTMLButtonElement;
}

/**
 * <fox-followups> (FOX-362): the follow-ups of every ticket, by repo; by
 * default only the ones worth attention. A search under that default looks
 * through all of them, under another filter only through that one's. Each repo
 * with ungraded ones, or ones shown, has its count and Triage, which asks for
 * a triage session with `fox-triage` (the repo's name).
 */
export class FoxFollowups extends HTMLElement {
	keywords?: KeywordStore;
	/** Undefined until the hub's answer is there. */
	#views?: readonly FollowupView[];
	#repos: readonly Repo[] = [];
	#built = false;
	readonly #busy = new BusyKeys();
	readonly #items = new Map<string, FoxFollowup>();
	readonly #groups = new Map<string, Group>();
	readonly #show = el(
		"select",
		{ name: "show", "aria-label": "Which follow-ups to show" },
		...SHOW.map(([value, name]) => el("option", { value }, name)),
	);
	readonly #search = el("input", {
		type: "search",
		"aria-label": "Search follow-ups",
		placeholder: "Search all follow-ups",
	});
	readonly #body = el("div.followup-list");
	readonly #none = el("p.sub");

	set views(v: readonly FollowupView[] | undefined) {
		this.#views = v;
		this.#render();
	}

	set repos(r: readonly Repo[]) {
		this.#repos = r;
		this.#render();
	}

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.classList.add("pane", "new");
		this.#show.onchange = () => this.#render();
		this.#search.oninput = () => this.#render();
		this.replaceChildren(
			el(
				"h2",
				{},
				backButton(() => emit(this, "fox-ticket-back", null)),
				"Follow-ups",
			),
			el(
				"p.sub",
				{},
				`What ticket sessions found outside their own ticket. Worth attention: open, and severe or met by ${RECURRING_TICKETS} tickets or more.`,
			),
			el("div.ticket-filter", {}, this.#show, this.#search),
			this.#body,
		);
		this.#render();
	}

	#render() {
		if (!this.#built) return;
		const show = this.#show.value as Show;
		const query = this.#search.value.trim().toLowerCase();
		const all = this.#views ?? [];
		const shown = all.filter((v) =>
			query
				? followupMatches(v, query) && (show === "attention" || shows(v, show))
				: shows(v, show),
		);
		const ungraded = Map.groupBy(all.filter(isUngraded), (v) => v.origin.repo);
		const byRepo = Map.groupBy(shown, (v) => v.origin.repo);
		const live = new Set(shown.map((v) => v.ref));
		for (const ref of this.#items.keys())
			if (!live.has(ref)) this.#items.delete(ref);
		const repos = [
			...new Set([...byRepo.keys(), ...ungraded.keys()]),
		].toSorted();
		setText(
			this.#none,
			this.#views ? "No follow-ups to show." : "Loading follow-ups…",
		);
		reconcile(this.#body, [
			...repos.map((repo) =>
				this.#group(
					repo,
					byRepo.get(repo) ?? [],
					ungraded.get(repo)?.length ?? 0,
				),
			),
			shown.length === 0 && this.#none,
		]);
	}

	#group(repo: string, views: FollowupView[], ungraded: number): HTMLElement {
		let g = this.#groups.get(repo);
		if (!g) {
			const triage = el("button", {}, "Triage");
			triage.onclick = () =>
				void this.#busy.run(repo, triage, request(this, "fox-triage", repo));
			g = {
				box: el("section.followup-repo", { "data-repo": repo }),
				ungraded: el("span.sub"),
				triage,
			};
			this.#groups.set(repo, g);
		}
		g.ungraded.textContent = `${ungraded} ungraded`;
		reconcile(g.box, [
			el(
				"div.followup-repo-head",
				{},
				repoTag(repo, this.#repos),
				g.ungraded,
				g.triage,
			),
			...views.map((v) => this.#item(v)),
		]);
		return g.box;
	}

	#item(v: FollowupView): FoxFollowup {
		let item = this.#items.get(v.ref);
		if (!item) {
			item = el("fox-followup");
			item.across = true;
			item.keywords = this.keywords;
			this.#items.set(v.ref, item);
		}
		item.view = v;
		return item;
	}
}

customElements.define("fox-followups", FoxFollowups);

declare global {
	interface HTMLElementTagNameMap {
		"fox-followups": FoxFollowups;
	}
	interface HTMLElementEventMap {
		"fox-triage": CustomEvent<string>;
	}
}
