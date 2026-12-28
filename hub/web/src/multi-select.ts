import { el, icon, reconcile, showText, stylesheet } from "./dom.ts";
import {
	type MultiOption,
	normalizeChoices,
	toggleChoice,
} from "./multi-choice.ts";
import "./listbox.ts";
import "./tag.ts";
import { emit } from "./ticket-util.ts";

/** Tags shown in the box before the rest fold into 「+N」. */
const MAX_TAGS = 3;

let nextId = 0;

/** The event started on a tag's remove button (the button inside a <fox-tag>'s shadow root, or its icon). */
const onRemove = (e: Event) =>
	e.composedPath().some((n) => n instanceof HTMLButtonElement);

/**
 * <fox-multi-select> (FOX-52): a multiple-choice dropdown. Closed, the
 * box shows the first three chosen options as tags (each with a remove button that
 * removes it) and 「+N」 for the rest; nothing chosen = no filter. Click or
 * Enter / Space / ↓ opens the option list, a click or Enter / Space toggles
 * an option and the list stays open; a click outside or Esc closes it.
 * The parent sets `options`, `value` and `label` (the box's aria-label);
 * every change by the user fires `fox-multi-change` with the chosen values
 * in option order. Setting `value` fires nothing and keeps the list open.
 *
 * Form-associated (FOX-61): inside a <form>, the attribute `name` puts each
 * chosen value into its FormData under that name (option order), and
 * `required` makes it invalid (valueMissing) while nothing is chosen.
 *
 * FOX-57: the first shadow DOM element (the template for generic widgets,
 * see .claude/rules/web.md 前端規則): box and list live in an open shadow root styled
 * by hub/web/assets/multi-select.css through a <link>; app.css sets only
 * the host's own size. FOX-60: the box's tags are filled, removable
 * <fox-tag>s (another generic shadow element). A remove button the mouse presses keeps
 * the focus on the box; one removed from the keyboard hands it back there.
 */
export class FoxMultiSelect extends HTMLElement {
	static formAssociated = true;
	static observedAttributes = ["name", "required"];
	readonly #internals = this.attachInternals();
	#built = false;
	#options: readonly MultiOption[] = [];
	#value: string[] = [];
	#open = false;
	readonly #prefix = `fox-ms-${nextId++}`;
	readonly #box = el("div.ms-box", {
		role: "combobox",
		tabindex: "0",
		"aria-haspopup": "listbox",
		"aria-expanded": "false",
	});
	readonly #tags = new Map<string, HTMLElement>();
	readonly #more = el("span.ms-more");
	readonly #empty = el("span.ms-empty", {}, "All");
	readonly #arrow = el("span.ms-arrow", { "aria-hidden": "true" });
	/** The option list (FOX-92): light, in this shadow root next to the box, so the box's aria-activedescendant resolves. */
	readonly #list = el("fox-listbox.ms-list", { hidden: true });
	/** A pointerdown outside the element (events from inside the shadow root are retargeted, so ask composedPath). */
	readonly #outside = (e: PointerEvent) => {
		if (!e.composedPath().includes(this)) this.#setOpen(false);
	};

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.#list.id = `${this.#prefix}-list`;
		this.#list.multiple = true;
		this.#list.owner = this.#box;
		this.#list.addEventListener("fox-listbox-pick", (e) => {
			const o = this.#options[e.detail];
			if (o) this.#toggle(o);
		});
		// A tag's remove button does its own thing: neither its click nor its keys open the list.
		this.#box.onclick = (e) => {
			if (!onRemove(e)) this.#setOpen(!this.#open);
		};
		this.#box.onkeydown = (e) => {
			if (e.composedPath()[0] === this.#box) this.#key(e);
		};
		const root = this.attachShadow({ mode: "open" });
		// Tab away (focus leaving the element) closes it.
		// Focus leaving the box (Tab away, or onto a tag's remove button) closes it.
		root.addEventListener("focusout", (e) => {
			if ((e as FocusEvent).relatedTarget !== this.#box) this.#setOpen(false);
		});
		root.append(
			stylesheet("multi-select.css"),
			stylesheet("listbox.css"),
			this.#box,
			this.#list,
		);
		// A click its <fox-field>'s label forwards lands on the host itself
		// (clicks inside the shadow root are retargeted to it too, so ask
		// composedPath): focus the box, as a native control would.
		this.addEventListener("click", (e) => {
			if (e.composedPath()[0] === this) this.#box.focus();
		});
		this.#renderOptions();
		this.#render();
	}

	disconnectedCallback() {
		this.#setOpen(false);
	}

	attributeChangedCallback() {
		this.#syncForm();
	}

	get form(): HTMLFormElement | null {
		return this.#internals.form;
	}
	get name(): string {
		return this.getAttribute("name") ?? "";
	}
	get required(): boolean {
		return this.hasAttribute("required");
	}
	set required(on: boolean) {
		this.toggleAttribute("required", on);
	}
	get validity(): ValidityState {
		return this.#internals.validity;
	}
	get validationMessage(): string {
		return this.#internals.validationMessage;
	}
	get willValidate(): boolean {
		return this.#internals.willValidate;
	}
	checkValidity(): boolean {
		return this.#internals.checkValidity();
	}
	/** The host itself takes no focus: the box does. */
	override focus(opts?: FocusOptions) {
		this.#box.focus(opts);
	}
	formResetCallback() {
		this.value = [];
	}

	/** The chosen values into the form's data, and required checked. */
	#syncForm() {
		const data = new FormData();
		if (this.name) for (const v of this.#value) data.append(this.name, v);
		this.#internals.setFormValue(data);
		if (this.required && !this.#value.length)
			this.#internals.setValidity({ valueMissing: true }, "Required");
		else this.#internals.setValidity({});
	}

	set label(text: string) {
		this.#box.setAttribute("aria-label", text);
	}

	set options(opts: readonly MultiOption[]) {
		this.#options = opts;
		this.#value = normalizeChoices(this.#options, this.#value);
		this.#syncForm();
		if (this.#built) this.#renderOptions();
		this.#render();
	}

	get value(): string[] {
		return [...this.#value];
	}
	set value(v: readonly string[]) {
		const next = normalizeChoices(this.#options, v);
		if (next.join("\n") === this.#value.join("\n")) return;
		this.#value = next;
		this.#syncForm();
		this.#render();
	}

	/** `o` switched on or off by the user. */
	#toggle(o: MultiOption) {
		this.#value = toggleChoice(this.#options, this.#value, o.value);
		this.#syncForm();
		this.#render();
		emit(this, "fox-multi-change", this.value);
	}

	#setOpen(open: boolean) {
		if (this.#open === open) return;
		this.#open = open;
		if (open) {
			document.addEventListener("pointerdown", this.#outside);
			this.#render();
			this.#list.show(
				this.#options.findIndex((o) => this.#value.includes(o.value)),
			);
		} else {
			document.removeEventListener("pointerdown", this.#outside);
			this.#list.hide();
			this.#render();
		}
	}

	#key(e: KeyboardEvent) {
		// Open, ↓ / ↑ and Enter / Space (toggle) are the list's; closed, they open it.
		if (this.#list.key(e)) return;
		if (this.#list.uses(e)) this.#setOpen(true);
		else if (e.key === "Escape" && this.#open) this.#setOpen(false);
		else return;
		e.preventDefault();
	}

	/** The list's options; rebuilt only when the options change. */
	#renderOptions() {
		this.#list.items = this.#options.map((o) =>
			el("span.ms-label", {}, o.label),
		);
		// Tags carry their option's label: build them again from the new options.
		for (const tag of this.#tags.values()) tag.remove();
		this.#tags.clear();
	}

	#tag(o: MultiOption): HTMLElement {
		let tag = this.#tags.get(o.value);
		if (!tag) {
			const t = el("fox-tag", { filled: true, removable: true }, o.label);
			// A mouse press on the remove button leaves the focus (and an open list) where it is;
			// one on the label focuses the box like any press on it.
			t.onpointerdown = (e) => {
				if (onRemove(e)) e.preventDefault();
			};
			t.addEventListener("fox-tag-remove", () => {
				const focused = this.shadowRoot?.activeElement === t;
				this.#toggle(o);
				if (focused) this.#box.focus();
			});
			tag = t;
			this.#tags.set(o.value, tag);
		}
		return tag;
	}

	#render() {
		if (!this.#built) return;
		const chosen = this.#options.filter((o) => this.#value.includes(o.value));
		const rest = chosen.length - MAX_TAGS;
		showText(this.#more, rest > 0 ? `+${rest}` : "");
		reconcile(this.#box, [
			...chosen.slice(0, MAX_TAGS).map((o) => this.#tag(o)),
			this.#more,
			!chosen.length && this.#empty,
			this.#arrow,
		]);
		this.#list.selected = this.#options.map((o) =>
			this.#value.includes(o.value),
		);
		this.#box.setAttribute("aria-expanded", String(this.#open));
		const arrow = this.#open ? "chevron-up" : "chevron-down";
		if (this.#arrow.dataset.icon !== arrow) {
			this.#arrow.dataset.icon = arrow;
			this.#arrow.replaceChildren(icon(arrow));
		}
	}
}

customElements.define("fox-multi-select", FoxMultiSelect);

declare global {
	interface HTMLElementTagNameMap {
		"fox-multi-select": FoxMultiSelect;
	}
	interface HTMLElementEventMap {
		/** The chosen values, in option order, after the user changed them. */
		"fox-multi-change": CustomEvent<string[]>;
	}
}
