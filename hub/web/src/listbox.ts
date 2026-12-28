import { el, icon } from "./dom.ts";

let nextId = 0;

/** One option's content: text or nodes, put inside its row. */
export type ListboxItem = Node | string | readonly (Node | string)[];

/**
 * <fox-listbox> (FOX-92): a dropdown's option list, driven from an input that
 * keeps the focus (the chat box, a multi-select's box). Generic: options
 * come in as content, picks go out as `fox-listbox-pick` (the option's
 * index). The host forwards its keys to `key(e)`: ↓ / ↑ move the active
 * option round the list (scrolled into view), Enter picks it (Space too
 * when `multiple`). A click picks an option without taking the focus.
 *
 * Light DOM on purpose: the owner points its `aria-activedescendant` at
 * the active option, and an id only resolves in the same tree scope, so
 * the options must sit next to the owner (in the page, or in the owner's
 * shadow root). Styled by hub/web/assets/listbox.css, which the page and
 * every shadow root holding one load with `stylesheet()`.
 */
export class FoxListbox extends HTMLElement {
	readonly #prefix = `fox-lb-${nextId++}`;
	#owner?: HTMLElement;
	#opts: HTMLElement[] = [];
	#selected: readonly boolean[] = [];
	#active = 0;
	#multiple = false;

	connectedCallback() {
		this.setAttribute("role", "listbox");
		this.id ||= this.#prefix;
		this.#sync();
		// A press anywhere in the list (padding, scrollbar) keeps the focus where it is.
		this.onmousedown = (e) => e.preventDefault();
	}

	/** The element that keeps the focus: gets `aria-controls` and `aria-activedescendant`. */
	set owner(o: HTMLElement) {
		this.#owner = o;
		this.#sync();
	}

	/** Several options can be selected (`aria-multiselectable`, a check per row, Space picks). */
	get multiple(): boolean {
		return this.#multiple;
	}
	set multiple(on: boolean) {
		this.#multiple = on;
		this.#sync();
	}

	/** The options, in order; the active one becomes the first. */
	set items(items: readonly ListboxItem[]) {
		this.#opts = items.map((content, i) => {
			const row = el("div.lb-opt", {
				role: "option",
				id: `${this.#prefix}-${i}`,
			});
			if (this.#multiple)
				row.append(
					el("span.lb-check", { "aria-hidden": "true" }, icon("check")),
				);
			row.append(...[content].flat());
			row.onclick = () => {
				this.active = i;
				this.#pick();
			};
			return row;
		});
		this.replaceChildren(...this.#opts);
		this.#active = 0;
		this.#sync();
	}

	/** Which options are selected (`multiple`); single, the active one is. */
	set selected(flags: readonly boolean[]) {
		this.#selected = flags;
		this.#sync();
	}

	get open(): boolean {
		return !this.hidden;
	}

	/** Index of the option the keyboard is on. */
	get active(): number {
		return this.#active;
	}
	set active(i: number) {
		this.#active = Math.min(Math.max(i, 0), Math.max(this.#opts.length - 1, 0));
		this.#sync();
		this.#scrollToActive();
	}

	/** Shows the list with option `active` active. */
	show(active = 0) {
		this.hidden = false;
		this.active = active;
	}

	hide() {
		this.hidden = true;
		this.#sync();
	}

	/**
	 * A key the owner got, while the list is open: ↓ / ↑ / Enter (Space when
	 * `multiple`). True (and `preventDefault`ed) when the list used it.
	 */
	key(e: KeyboardEvent): boolean {
		const n = this.#opts.length;
		if (!this.open || !n || e.isComposing || !this.uses(e)) return false;
		if (e.key === "ArrowDown" || e.key === "ArrowUp")
			this.active = (this.#active + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
		else this.#pick();
		e.preventDefault();
		return true;
	}

	/** Whether `e` is one of the keys `key(e)` acts on (a closed dropdown may open on them). */
	uses(e: KeyboardEvent): boolean {
		return (
			e.key === "ArrowDown" ||
			e.key === "ArrowUp" ||
			e.key === "Enter" ||
			(e.key === " " && this.#multiple)
		);
	}

	#pick() {
		this.dispatchEvent(
			new CustomEvent<number>("fox-listbox-pick", { detail: this.#active }),
		);
	}

	#sync() {
		if (!this.isConnected) return;
		if (this.#multiple) this.setAttribute("aria-multiselectable", "true");
		else this.removeAttribute("aria-multiselectable");
		this.#opts.forEach((o, i) => {
			const on = i === this.#active;
			o.classList.toggle("active", this.open && on);
			o.setAttribute(
				"aria-selected",
				String(this.#multiple ? !!this.#selected[i] : on),
			);
		});
		const owner = this.#owner;
		if (!owner) return;
		owner.setAttribute("aria-controls", this.id);
		const active = this.open && this.#opts[this.#active];
		if (active) owner.setAttribute("aria-activedescendant", active.id);
		else owner.removeAttribute("aria-activedescendant");
	}

	/** Scrolls the list (only the list, never the page around it) to the active option. */
	#scrollToActive() {
		const o = this.#opts[this.#active];
		if (!o || !this.open) return;
		const box = this.getBoundingClientRect();
		const r = o.getBoundingClientRect();
		const top = box.top + this.clientTop;
		if (r.top < top) this.scrollTop -= top - r.top;
		else if (r.bottom > top + this.clientHeight)
			this.scrollTop += r.bottom - top - this.clientHeight;
	}
}

customElements.define("fox-listbox", FoxListbox);

declare global {
	interface HTMLElementTagNameMap {
		"fox-listbox": FoxListbox;
	}
	interface HTMLElementEventMap {
		/** The index of the option the user picked (Enter, Space when multiple, or a click). */
		"fox-listbox-pick": CustomEvent<number>;
	}
}
