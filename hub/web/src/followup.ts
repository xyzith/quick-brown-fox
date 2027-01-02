import type {
	FollowupSeverity,
	FollowupStatus,
	FollowupView,
} from "../../../shared/src/index.ts";
import {
	parseFollowupRef,
	plannedIn,
	ticketRef,
} from "../../../shared/src/index.ts";
import { BusyKeys, el, reconcile, request } from "./dom.ts";
import type { KeywordStore } from "./keyword-store.ts";
import { renderMarkdown } from "./markdown.ts";
import { sessionHref, ticketHref } from "./router.ts";
import "./tag.ts";
import type { TagTone } from "./tag.ts";
import { FOLLOWUP_KIND } from "./ticket-util.ts";

type FollowupChange =
	| { state: "open" | "fixed" | "acceptable" }
	| { severity: FollowupSeverity };

type FollowupAction =
	| { a: "draft"; followup: string }
	| { a: "set"; followup: string; body: FollowupChange };

export interface FollowupActionDetail {
	/** The ticket that recorded it. */
	ticket: number;
	action: FollowupAction;
}

const SEVERITY: Record<FollowupSeverity, string> = {
	severe: "Severe",
	later: "Later",
};

export const FOLLOWUP_STATUS: Record<FollowupStatus, string> = {
	open: "Open",
	converted: "Has a ticket",
	acceptable: "Acceptable",
	fixed: "Fixed",
	merged: "Merged",
};

/**
 * <fox-followup> (FOX-362): one follow-up with all the owner can do to it, on
 * its ticket's page and, with `across`, in the list over all tickets (named by
 * its full ref, the note folded). Set `view`; an action goes out as
 * `fox-followup-action` on the ticket that recorded it. Updated in place.
 */
export class FoxFollowup extends HTMLElement {
	across = false;
	keywords?: KeywordStore;
	#view?: FollowupView;
	/** What is drawn now: a hint that changes nothing here draws nothing. */
	#drawn = "";
	readonly #busy = new BusyKeys();
	readonly #buttons = new Map<string, HTMLButtonElement>();
	/** Rendered texts, so an open selection or fold survives an update. */
	readonly #texts = new Map<string, HTMLElement>();
	readonly #fold = el("details", {}, el("summary", {}, "Note"));

	set view(v: FollowupView) {
		this.#view = v;
		if (this.isConnected) this.#render();
	}

	connectedCallback() {
		this.#render();
	}

	#render() {
		const v = this.#view;
		if (!v) return;
		const { f } = v;
		const drawn = JSON.stringify([f, v.status, v.tickets]);
		if (drawn === this.#drawn) return;
		this.#drawn = drawn;
		this.classList.add("followup");
		this.dataset.followup = this.across ? v.ref : f.id;
		const note = [
			this.#text("note", f.note),
			...(f.seen ?? []).map((s, i) =>
				this.#text(`seen${i}`, s.note, `${ticketRef(s.ticket)} met it: `),
			),
		];
		if (this.across) reconcile(this.#fold, [this.#fold.firstChild, ...note]);
		reconcile(this, [
			el(
				"strong",
				{},
				`${this.across ? v.ref : f.id} ${f.title}`,
				...this.#tags(v),
			),
			f.effect && this.#text("effect", f.effect, "In ordinary use: "),
			...(this.across ? [this.#fold] : note),
			f.gradeReason && this.#text("grade", f.gradeReason, "Graded: "),
			this.#closed(v),
			el("div.sub", {}, "Met by ", ...links(v.tickets)),
			el("div.actions", {}, ...this.#actions(v)),
		]);
	}

	#tags({ f, status }: FollowupView): HTMLElement[] {
		const tag = (text: string, tone: TagTone) => el("fox-tag", { tone }, text);
		return [
			el("fox-tag", {}, FOLLOWUP_KIND[f.kind]),
			f.severity
				? tag(SEVERITY[f.severity], f.severity === "severe" ? "bad" : "muted")
				: tag("Ungraded", "ask"),
			tag(FOLLOWUP_STATUS[status], status === "fixed" ? "good" : "muted"),
		];
	}

	/** Why it is closed, and what it was merged into. */
	#closed({ f }: FollowupView): HTMLElement | false {
		const c = f.closed;
		const into = parseFollowupRef(c?.into);
		if (!c || (!c.reason && !into)) return false;
		return el(
			"div.followup-closed",
			{},
			into &&
				el(
					"div.sub",
					{},
					"Merged into ",
					el("a.link", { href: ticketHref(into.ticket) }, c.into),
				),
			c.reason && this.#text("reason", c.reason, "Why: "),
		);
	}

	#actions(v: FollowupView): HTMLElement[] {
		const { f, status } = v;
		const out: HTMLElement[] = [];
		const planner = plannedIn(v);
		if (f.convertedTo !== undefined && status !== "open")
			out.push(
				el(
					"a.link",
					{ href: ticketHref(f.convertedTo) },
					`Became ${ticketRef(f.convertedTo)}`,
				),
			);
		else if (planner)
			out.push(
				el(
					"a.link",
					{ href: sessionHref(planner) },
					"Planning (open the chat)",
				),
			);
		else if (status === "open")
			out.push(this.#button("Make draft", { a: "draft", followup: f.id }));
		const set = (text: string, body: FollowupChange) =>
			out.push(this.#button(text, { a: "set", followup: f.id, body }));
		if (status === "open") {
			set("Mark fixed", { state: "fixed" });
			set("Acceptable", { state: "acceptable" });
		}
		if (status === "open" || status === "converted") {
			if (f.severity !== "severe") set("Severe", { severity: "severe" });
			if (f.severity !== "later") set("Later", { severity: "later" });
		} else set("Reopen", { state: "open" });
		return out;
	}

	/** Kept by its text, so it stays focused, and busy, over an update. */
	#button(text: string, action: FollowupAction): HTMLButtonElement {
		let b = this.#buttons.get(text);
		if (!b) {
			const made = el("button", {}, text);
			made.onclick = () => {
				if (!this.#view) return;
				const work = request<FollowupActionDetail>(
					this,
					"fox-followup-action",
					{
						ticket: this.#view.origin.id,
						action,
					},
				);
				void this.#busy.run(text, made, work);
			};
			this.#buttons.set(text, made);
			b = made;
		}
		return b;
	}

	#text(place: string, text: string, lead = ""): HTMLElement {
		const key = `${place}:${text}`;
		let n = this.#texts.get(key);
		if (!n) {
			const blocks = renderMarkdown(text);
			if (lead) {
				// A list or a code block starts below the lead, not beside it.
				if (blocks[0]?.localName !== "p") blocks.unshift(el("p"));
				blocks[0].prepend(lead);
			}
			n = el("div.md.sub", {}, ...blocks);
			this.#texts.set(key, n);
			const repo = this.#view?.origin.repo;
			if (repo) void this.keywords?.mark([n], repo);
		}
		return n;
	}
}

/** `FOX-7, FOX-9`, each a link. */
const links = (tickets: readonly number[]) =>
	tickets.flatMap((id, i) => [
		i > 0 && ", ",
		el("a.link", { href: ticketHref(id) }, ticketRef(id)),
	]);

customElements.define("fox-followup", FoxFollowup);

declare global {
	interface HTMLElementEventMap {
		"fox-followup-action": CustomEvent<FollowupActionDetail>;
	}
	interface HTMLElementTagNameMap {
		"fox-followup": FoxFollowup;
	}
}
