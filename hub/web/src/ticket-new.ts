import type { ImageAttachment, Repo } from "../../../shared/src/index.ts";
import { firstMessageAttach } from "./attach.ts";
import { backButton } from "./back-button.ts";
import { el, request } from "./dom.ts";
import { formText } from "./form.ts";
import {
	lastRepo,
	noReposNote,
	refreshRepoSelect,
	rememberRepo,
	repoSelect,
	type Store,
} from "./repos.ts";
import { emit } from "./ticket-util.ts";

/**
 * <fox-ticket-new>: ＋ 新工單. What the owner wants, in their words, and a
 * repo, with images (FOX-95: `<fox-attach>`, whose refusals bubble up as
 * `fox-attach-error` / `fox-attach-change`); 開始討論 fires
 * `fox-ticket-plan {repo, text, images}` and `<fox-tickets>`
 * starts a planner session (`answer`: 開始討論 stays busy until it is
 * done). The element stays while that runs, so a failed start keeps what
 * was typed.
 */
export class FoxTicketNew extends HTMLElement {
	store!: Store;
	#repos: readonly Repo[] = [];
	#repo?: HTMLSelectElement;
	#built = false;

	get repos() {
		return this.#repos;
	}
	/** A new list (FOX-134): the select offers it, what is typed stays. */
	set repos(r: readonly Repo[]) {
		this.#repos = r;
		if (this.#repo)
			refreshRepoSelect(this.#repo, lastRepo(this.store, r), this.store, r);
	}

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.classList.add("pane", "new");
		const repo = repoSelect(
			lastRepo(this.store, this.repos),
			this.store,
			this.repos,
			"repo",
		);
		this.#repo = repo;
		const text = el("textarea", {
			name: "text",
			"data-missing": "Say what you want to build first",
			rows: "6",
			placeholder:
				"In your own words: the planner asks what it needs, then writes a draft.",
		});
		const start = el(
			"button.primary",
			{ type: "submit", disabled: !this.repos.length },
			"Start planning",
		);
		// FOX-95: screenshots or mock-ups the planner sees from its first turn.
		const attach = firstMessageAttach(text, start);
		const form = el(
			"fox-form",
			{},
			el(
				"fox-field",
				{ label: "What do you want to build?", required: true },
				text,
			),
			attach,
			el("fox-field", { label: "Repo" }, repo),
			...noReposNote(this.repos),
			start,
		);
		form.submit = (d) => {
			const r = formText(d, "repo");
			rememberRepo(this.store, r, this.repos);
			return request(this, "fox-ticket-plan", {
				repo: r,
				text: formText(d, "text").trim(),
				images: attach.images,
			});
		};
		this.replaceChildren(
			backButton(() => emit(this, "fox-ticket-back", null)),
			el("h2", {}, "New ticket"),
			form,
		);
	}
}

customElements.define("fox-ticket-new", FoxTicketNew);

declare global {
	interface HTMLElementTagNameMap {
		"fox-ticket-new": FoxTicketNew;
	}
	interface HTMLElementEventMap {
		"fox-ticket-plan": CustomEvent<{
			repo: string;
			text: string;
			images: ImageAttachment[];
		}>;
	}
}
