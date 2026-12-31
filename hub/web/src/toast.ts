import { el, icon, setText, stylesheet } from "./dom.ts";

/**
 * What kind of message a toast shows: an error, something that
 * worked (FOX-205), or how things are now (FOX-276). The colours: toast.css.
 */
export type ToastTone = "bad" | "good" | "info";

/**
 * <fox-toast> (FOX-86): one message floating at the bottom centre of the
 * viewport, with a dismiss button (an x icon; focusable, Enter / Space) that hides it and fires
 * `fox-toast-dismiss`, and before it a button named `action` ("" = none)
 * that fires `fox-toast-action`. Generic (no hub types): the caller sets `message`
 * ("" = hidden) and `tone`; which message wins is the caller's (see
 * `ToastFeed`). Hidden (`hidden`) while there is nothing to show.
 */
export class FoxToast extends HTMLElement {
	#root: ShadowRoot | undefined;
	#message = "";
	#action = "";
	readonly #text = el("p.text", { role: "alert" });
	readonly #act = el("button.action", { type: "button" });
	readonly #x = el(
		"button.x",
		{ type: "button", "aria-label": "Dismiss" },
		icon("x"),
	);

	connectedCallback() {
		if (this.#root) return;
		this.#root = this.attachShadow({ mode: "open" });
		this.#x.onclick = () => {
			this.hidden = true;
			this.dispatchEvent(
				new CustomEvent("fox-toast-dismiss", { detail: null, bubbles: true }),
			);
		};
		this.#act.onclick = () => {
			this.dispatchEvent(
				new CustomEvent("fox-toast-action", { detail: null, bubbles: true }),
			);
		};
		this.#root.append(stylesheet("toast.css"), this.#text, this.#act, this.#x);
		this.#render();
	}

	/** The text shown ("" = none: the toast hides). */
	get message(): string {
		return this.#message;
	}
	set message(t: string) {
		this.#message = t;
		this.#render();
	}

	/** The label of the button next to the message ("" = no button). */
	set action(label: string) {
		this.#action = label;
		this.#render();
	}

	set tone(t: ToastTone) {
		this.setAttribute("tone", t);
	}

	#render() {
		if (!this.#root) return;
		setText(this.#text, this.#message);
		setText(this.#act, this.#action);
		this.#act.hidden = !this.#action;
		this.hidden = !this.#message;
	}
}

customElements.define("fox-toast", FoxToast);

declare global {
	interface HTMLElementTagNameMap {
		"fox-toast": FoxToast;
	}
	interface HTMLElementEventMap {
		/** The toast's dismiss button was pressed (it hid itself). */
		"fox-toast-dismiss": CustomEvent<null>;
		/** The button next to the message was pressed. */
		"fox-toast-action": CustomEvent<null>;
	}
}
