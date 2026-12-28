import type {
	ImageAttachment,
	Repo,
	Ticket,
} from "../../../shared/src/index.ts";
import {
	KIND_LABEL,
	kindOf,
	priorityOf,
	TICKET_KINDS,
	type TicketKind,
	ticketRef,
} from "../../../shared/src/index.ts";
import { backButton } from "./back-button.ts";
import "./attach.ts";
import { el, reconcile, request } from "./dom.ts";
import { formText } from "./form.ts";
import { refreshRepoSelect, repoSelect, type Store } from "./repos.ts";
import { depsField, emit, idsOf, prioritySelect } from "./ticket-util.ts";

/** What each kind's option says about its flow (FOX-104). */
const KIND_HINT: Record<TicketKind, string> = {
	feature: "new behaviour: e2e tests first",
	bug: "reproduce, find the root cause, minimal fix",
	refactor: "same behaviour, tests stay green",
	docs: "AI docs, checked by a cold read",
	art: "pictures: you pick from candidates, round by round",
};

/** A draft's spec as the form sends it (PUT /admin/api/tickets/:id). */
export interface TicketSpecEdit {
	title: string;
	repo: string;
	story: string;
	acceptance: string[];
	weight: string;
	kind: string;
	priority: string;
	dependsOn: string[];
	/** The draft's images as they are to be (FOX-97): the whole list. */
	images: ImageAttachment[];
}

/**
 * <fox-ticket-form>: edit a draft's spec by hand (「編輯」). `<fox-tickets>`
 * sets `ticket`; the fields are filled from the first one and then belong
 * to the owner: a later `ticket` for the same id (the hub pushed a change)
 * leaves what is typed, and the focus, alone. 儲存 fires `fox-ticket-save`;
 * 清單 (back) fires `fox-ticket-back`.
 */
export class FoxTicketForm extends HTMLElement {
	store!: Store;
	#repos: readonly Repo[] = [];
	#repo?: HTMLSelectElement;
	#built = false;
	#ticket?: Ticket;
	/** The ticket the fields were filled from. */
	#filled?: number;

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.classList.add("pane", "new");
		this.#render();
	}

	get repos() {
		return this.#repos;
	}
	/** A new list (FOX-134): the select offers it, the ticket's own repo stays. */
	set repos(r: readonly Repo[]) {
		this.#repos = r;
		if (this.#repo && this.#ticket)
			refreshRepoSelect(this.#repo, this.#ticket.repo, this.store, r);
	}

	set ticket(t: Ticket) {
		this.#ticket = t;
		if (this.#filled !== t.id) this.#render();
	}

	#back() {
		return backButton(() => emit(this, "fox-ticket-back", null));
	}

	#render() {
		if (!this.#built) return;
		const t = this.#ticket;
		if (!t) {
			reconcile(this, [this.#back(), el("p.sub", {}, "Loading…")]);
			return;
		}
		this.#filled = t.id;
		const title = el("input", { name: "title", value: t.title });
		const repo = repoSelect(t.repo, this.store, this.repos, "repo");
		this.#repo = repo;
		const weight = el(
			"select",
			{ name: "weight" },
			el(
				"option",
				{ value: "light", selected: t.weight !== "heavy" },
				"Light (an ordinary change)",
			),
			el(
				"option",
				{ value: "heavy", selected: t.weight === "heavy" },
				"Heavy (risky or wide: higher review effort)",
			),
		);
		const kind = el(
			"select",
			// Its name is the field's, not the field plus the chosen option's text.
			{ name: "kind", "aria-label": "Kind" },
			...TICKET_KINDS.map((k) =>
				el(
					"option",
					{ value: k, selected: kindOf(t) === k },
					`${KIND_LABEL[k]} (${KIND_HINT[k]})`,
				),
			),
		);
		const priority = prioritySelect(priorityOf(t), "priority");
		const depends = el("input", {
			name: "depends",
			value: depsField(t),
			placeholder: "Ticket ids, e.g. FOX-7, FOX-8",
		});
		const story = el("textarea", {
			name: "story",
			rows: "6",
			placeholder:
				"As …, I want …, so that …. Background, scope, what is left out.",
		});
		story.value = t.story;
		const acc = el("textarea", {
			name: "acceptance",
			rows: "6",
			placeholder:
				"One per line, ideally Given / When / Then. Each becomes an e2e test.",
		});
		acc.value = t.acceptance.map((c) => c.text).join("\n");
		// FOX-97: the image button and a paste into the story add, each
		// thumbnail's x removes; refusals bubble to the tab's toast.
		const attach = el("fox-attach");
		attach.per = "ticket";
		attach.images = t.images ?? [];
		attach.pasteFrom(story);
		const id = t.id;
		const form = el(
			"fox-form",
			{},
			el("fox-field", { label: "Title", required: true }, title),
			el("fox-field", { label: "Repo" }, repo),
			el("fox-field", { label: "Kind" }, kind),
			el("fox-field", { label: "Weight" }, weight),
			el("fox-field", { label: "Priority" }, priority),
			el("fox-field", { label: "Depends on" }, depends),
			el("fox-field", { label: "Story" }, story),
			el("div.field-images", {}, el("span", {}, "Images"), attach),
			el("fox-field", { label: "Acceptance criteria" }, acc),
			el("button.primary", { type: "submit" }, "Save"),
		);
		form.submit = (d) =>
			request<{ id: number; spec: TicketSpecEdit }>(this, "fox-ticket-save", {
				id,
				spec: {
					title: formText(d, "title"),
					repo: formText(d, "repo"),
					story: formText(d, "story"),
					acceptance: formText(d, "acceptance").split("\n"),
					weight: formText(d, "weight"),
					kind: formText(d, "kind"),
					priority: formText(d, "priority"),
					dependsOn: idsOf(formText(d, "depends")),
					images: attach.images,
				},
			});
		this.replaceChildren(
			this.#back(),
			el("h2", {}, `Edit ${ticketRef(t.id)}`),
			form,
		);
	}
}

customElements.define("fox-ticket-form", FoxTicketForm);

declare global {
	interface HTMLElementTagNameMap {
		"fox-ticket-form": FoxTicketForm;
	}
	interface HTMLElementEventMap {
		"fox-ticket-save": CustomEvent<{ id: number; spec: TicketSpecEdit }>;
	}
}
