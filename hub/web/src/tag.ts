import { el, icon, stylesheet } from "./dom.ts";

/** The colours a tag can take: each is the :root variable of the same name (kw → --syn-kw). */
export type TagTone =
	| "muted"
	| "run"
	| "ask"
	| "fresh"
	| "good"
	| "bad"
	| "kw"
	/** --tag-hue at the tag's own `hue`; set by that property. */
	| "hue";

/**
 * <fox-tag> (FOX-60): a small label, the text its own content (a slot).
 * Generic (no hub types): the caller picks the colour with `tone` and the
 * look with attributes:
 * - default: outlined, text and border in the tone's colour (none: the
 *   inherited colour); `faint` draws the border in --line instead;
 * - `solid` (FOX-90): the tone's colour as background, --on-signal text,
 *   bold, no visible border (a signal: 會衝突);
 * - `tint` (FOX-239): the tone's colour as text on a faint background of the
 *   same colour, no visible border (a category, next to an outlined status);
 * - `filled`: --hover background, no border (a chosen value, e.g. in
 *   <fox-multi-select>), kept apart so a status never looks removable;
 * - `removable`: a remove button (an x icon) at the end (focusable, Enter / Space) that
 *   fires `fox-tag-remove`; the tag never removes itself. Its click and
 *   keys go on out like any button's: a clickable container (a combobox
 *   box) tells them apart by `composedPath()`.
 * With no text it is not shown (`:host(:empty)`).
 */
export class FoxTag extends HTMLElement {
	static observedAttributes = ["removable"];
	#root: ShadowRoot | undefined;
	readonly #x = el("button.x", { type: "button" }, icon("x"));
	readonly #slot = el("slot");

	connectedCallback() {
		if (this.#root) return;
		this.#root = this.attachShadow({ mode: "open" });
		this.#x.onclick = () =>
			this.dispatchEvent(
				new CustomEvent("fox-tag-remove", { detail: null, bubbles: true }),
			);
		this.#slot.addEventListener("slotchange", () => this.#label());
		this.#root.append(stylesheet("tag.css"), this.#slot);
		this.#render();
	}

	attributeChangedCallback() {
		this.#render();
	}

	/** The tag's colour (none: the inherited one). */
	set tone(t: TagTone | undefined) {
		if (t) this.setAttribute("tone", t);
		else this.removeAttribute("tone");
	}

	/** A colour by hue in degrees instead of a named tone, for a set of any size (FOX-239). */
	set hue(deg: number) {
		this.tone = "hue";
		this.style.setProperty("--hue", String(deg));
	}

	#render() {
		if (!this.#root) return;
		if (this.hasAttribute("removable")) {
			this.#label();
			this.#root.append(this.#x);
		} else this.#x.remove();
	}

	#label() {
		this.#x.setAttribute("aria-label", `Remove ${this.textContent ?? ""}`);
	}
}

customElements.define("fox-tag", FoxTag);

declare global {
	interface HTMLElementTagNameMap {
		"fox-tag": FoxTag;
	}
	interface HTMLElementEventMap {
		/** A removable tag's remove button was pressed. */
		"fox-tag-remove": CustomEvent<null>;
	}
}
