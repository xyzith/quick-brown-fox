import { el } from "./dom.ts";

/**
 * <fox-field label="…" required>: a label and the control inside it, laid
 * out as app.css lays out every `label`. `required` is put on the control.
 * (A control's own `data-missing` replaces the 「<label>必填」 the form
 * says when it is empty.)
 */
export class FoxField extends HTMLElement {
	#built = false;

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		const label = el("label", {}, this.getAttribute("label") ?? "");
		label.append(...this.childNodes);
		this.append(label);
		// The first form control inside: native, or a form-associated custom element.
		const c = [...label.querySelectorAll("*")].find(
			(e) =>
				e instanceof HTMLInputElement ||
				e instanceof HTMLSelectElement ||
				e instanceof HTMLTextAreaElement ||
				(e.constructor as { formAssociated?: boolean }).formAssociated,
		);
		if (c && this.hasAttribute("required")) c.setAttribute("required", "");
	}
}

customElements.define("fox-field", FoxField);

declare global {
	interface HTMLElementTagNameMap {
		"fox-field": FoxField;
	}
}
