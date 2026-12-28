import { el } from "./dom.ts";
import { formText } from "./form.ts";
import type { AskItem } from "./view.ts";

/** detail of `fox-ask-answer`: what the owner picked on a card. */
export interface AskAnswer {
	requestId: string;
	decision: "allow" | "deny";
	answers?: Record<string, string>;
}

/**
 * <fox-ask-card>: a question (AskUserQuestion) or a permission request from
 * claude. Answered → a summary; session gone (`live` false) → stale; else a
 * form. Answering fires `fox-ask-answer`; the chat sends it and calls `sent()`
 * or `failed()`. A card missing an answer is its <fox-form>'s: `fox-form-invalid`
 * says 「還沒回答：…」 (the chat shows it in its toast).
 */
export class FoxAskCard extends HTMLElement {
	#item?: AskItem;
	#live = false;
	#built = false;
	/** The shown kind, so a same-kind update does not wipe a half-filled form. */
	#shown = "";

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.#render();
	}

	set item(i: AskItem) {
		this.#item = i;
		this.#render();
	}
	get item(): AskItem | undefined {
		return this.#item;
	}
	/** The session still runs and can take an answer. */
	set live(v: boolean) {
		this.#live = v;
		this.#render();
	}

	/** The answer went out; the outcome arrives as the item's tool_result. */
	sent() {
		this.dataset.state = "sent";
		this.#unbusy();
	}
	failed() {
		this.#buttons(false);
	}

	#buttons(disabled: boolean) {
		for (const b of this.querySelectorAll("button")) b.disabled = disabled;
		if (!disabled) this.#unbusy();
	}

	/** The answer is no longer out (FOX-84). */
	#unbusy() {
		for (const b of this.querySelectorAll("button"))
			b.removeAttribute("aria-busy");
	}

	#emit<T>(type: string, detail: T) {
		this.dispatchEvent(new CustomEvent<T>(type, { detail, bubbles: true }));
	}

	/** Sends the answer; `by` shows busy (FOX-84) until it is sent or fails. */
	#answer(
		by: HTMLButtonElement,
		decision: "allow" | "deny",
		answers?: Record<string, string>,
	) {
		const item = this.#item;
		if (!item) return;
		this.#buttons(true);
		by.setAttribute("aria-busy", "true");
		this.#emit<AskAnswer>("fox-ask-answer", {
			requestId: item.requestId,
			decision,
			...(answers ? { answers } : {}),
		});
	}

	#render() {
		const item = this.#item;
		if (!this.#built || !item) return;
		const kind = item.outcome ? "done" : this.#live ? "form" : "stale";
		if (kind === this.#shown) return;
		this.#shown = kind;
		this.dataset.ask = item.requestId;
		if (kind === "form") delete this.dataset.state;
		else this.dataset.state = kind;
		const title = item.questions
			? "Claude asks"
			: `Claude wants to use ${item.toolName}`;
		if (item.outcome) {
			this.replaceChildren(
				el(
					`div.ask.done${item.outcome.ok ? "" : ".declined"}`,
					{},
					el(
						"div.ask-title",
						{},
						item.outcome.ok ? `${title} · Answered` : `${title} · Skipped`,
					),
					...(item.questions ?? []).map((q) => el("div.sub", {}, q.question)),
					el("div.sub", {}, item.outcome.text),
				),
			);
			return;
		}
		if (!this.#live) {
			this.replaceChildren(
				el(
					"div.ask.done",
					{},
					el("div.ask-title", {}, `${title} · Expired (the session ended)`),
					el("div.sub", {}, item.questions?.[0]?.question ?? item.summary),
				),
			);
			return;
		}
		this.replaceChildren(this.#form(item, title));
	}

	#form(item: AskItem, title: string): HTMLElement {
		const skip = el(
			"button",
			{ type: "button" },
			item.questions ? "Skip" : "Deny",
		);
		skip.onclick = () => this.#answer(skip, "deny");
		const ok = el(
			"button.primary",
			{ type: "submit" },
			item.questions ? "Send" : "Allow",
		);
		const card = el("fox-form");
		card.form.classList.add("ask");

		if (!item.questions) {
			card.append(
				el("div.ask-title", {}, title),
				el("code", {}, item.summary || "(no description)"),
				el("div.ask-actions", {}, skip, ok),
			);
			card.submit = () => this.#answer(ok, "allow");
			return card;
		}

		card.append(el("div.ask-title", {}, title));
		const groups = item.questions.map((q, qi) => {
			const name = `q-${item.requestId}-${qi}`;
			const type = q.multiSelect ? "checkbox" : "radio";
			// Required while nothing is picked: a pick or a custom answer answers it.
			const other = el("input.ask-other", {
				name: `${name}-other`,
				placeholder: "Other (write your own)",
				autocapitalize: "off",
				required: true,
				"data-missing": `Not answered yet: ${q.question}`,
			});
			const fs = el(
				"fieldset",
				{},
				el("legend", {}, q.header ? `${q.header}: ${q.question}` : q.question),
				...q.options.map((o) =>
					el(
						"label.opt",
						{},
						el("input", { type, name, value: o.label }),
						el(
							"span",
							{},
							o.label,
							o.description ? el("span.sub", {}, ` ${o.description}`) : "",
						),
					),
				),
				other,
			);
			const anyPicked = () =>
				fs.querySelector(`input[name="${name}"]:checked`) !== null;
			// Typing a custom answer clears a single-choice pick.
			other.oninput = () => {
				if (!q.multiSelect && other.value)
					for (const r of fs.querySelectorAll<HTMLInputElement>(
						`input[name="${name}"]`,
					))
						r.checked = false;
			};
			// After other.oninput (it bubbles here), before the form's recheck.
			fs.addEventListener("input", () => {
				other.required = !anyPicked();
			});
			card.append(fs);
			return { q, name };
		});
		card.append(el("div.ask-actions", {}, skip, ok));
		card.submit = (d) => {
			const answers: Record<string, string> = {};
			for (const g of groups) {
				const picked = d.getAll(g.name).map(String);
				const custom = formText(d, `${g.name}-other`).trim();
				if (custom) picked.push(custom);
				answers[g.q.question] = picked.join(", ");
			}
			this.#answer(ok, "allow", answers);
		};
		return card;
	}
}

customElements.define("fox-ask-card", FoxAskCard);

declare global {
	interface HTMLElementTagNameMap {
		"fox-ask-card": FoxAskCard;
	}
	interface HTMLElementEventMap {
		"fox-ask-answer": CustomEvent<AskAnswer>;
	}
}
