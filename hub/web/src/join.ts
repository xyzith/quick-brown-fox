import { busyUntil, el, setText } from "./dom.ts";
import { formText } from "./form.ts";

/** The code in groups of four, easier to compare by eye. */
export const codeText = (code: string) =>
	(code.match(/.{1,4}/g) ?? []).join(" ");

/** <fox-join>: asks for this browser to join the shared device list and shows the code to compare. */
export class FoxJoin extends HTMLElement {
	ask?: (name: string) => Promise<unknown>;
	confirm?: () => Promise<unknown>;
	#built = false;
	readonly #name = el("input", {
		name: "name",
		value: /Mobi|Android/.test(navigator.userAgent) ? "Phone" : "Computer",
		maxlength: "64",
		required: true,
	});
	readonly #form = el(
		"fox-form",
		{},
		el("fox-field", { label: "Device name " }, this.#name),
		el("button.primary", { type: "submit" }, "Request to join"),
	);
	readonly #code = el("div");
	readonly #wait = el("p");
	readonly #confirm = el("button", {}, "The codes match");
	readonly #waiting = el(
		"div",
		{ hidden: true },
		this.#code,
		this.#wait,
		this.#confirm,
	);

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.#form.submit = (d) => this.ask?.(formText(d, "name").trim());
		this.#confirm.onclick = () =>
			void busyUntil(this.#confirm, this.confirm?.() ?? Promise.resolve());
		this.append(
			el(
				"section.card",
				{},
				el("h3", {}, "Join with a paired browser"),
				el(
					"p.sub",
					{},
					"A browser on the shared list can approve this one, for all runners at once and without a terminal.",
				),
				this.#form,
				this.#waiting,
			),
		);
	}

	set asking(a: { code?: string; confirmed?: boolean } | undefined) {
		this.#form.hidden = !!a;
		this.#waiting.hidden = !a;
		this.#code.replaceChildren(
			...(a?.code ? [el("div.code.join-code", {}, codeText(a.code))] : []),
		);
		this.#confirm.hidden = !a?.code || !!a.confirmed;
		setText(
			this.#wait,
			a?.code
				? a.confirmed
					? "Waiting for Approve in the paired browser."
					: "In a paired browser, open Runners and find this browser under Devices. Only if it shows exactly this code, press The codes match here and Approve there, in any order."
				: "Waiting for the first shared list: create it in a paired browser, under Runners, Devices.",
		);
	}
}

customElements.define("fox-join", FoxJoin);

declare global {
	interface HTMLElementTagNameMap {
		"fox-join": FoxJoin;
	}
}
