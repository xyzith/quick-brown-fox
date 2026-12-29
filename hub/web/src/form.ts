import { el } from "./dom.ts";
// Every form puts its controls in <fox-field>: register it with the form.
import "./field.ts";
import { emit } from "./ticket-util.ts";

/**
 * What the form checks: a native control or a form-associated custom
 * element (<fox-multi-select>) that exposes the same Constraint Validation
 * properties.
 */
interface Control extends HTMLElement {
	readonly validity: ValidityState;
	readonly validationMessage: string;
	readonly willValidate: boolean;
}

/** A one-line or multi-line text box (not a checkbox, radio or button). */
function isTextBox(c: Element): c is HTMLInputElement | HTMLTextAreaElement {
	return (
		c instanceof HTMLTextAreaElement ||
		(c instanceof HTMLInputElement &&
			!["checkbox", "radio", "button", "submit", "file"].includes(c.type))
	);
}

/** A text entry of `data` ("" if missing), line ends as LF. */
export function formText(data: FormData, name: string): string {
	const v = data.get(name);
	return typeof v === "string" ? v.replace(/\r\n?/g, "\n") : "";
}

/**
 * Follows the problems `host`'s forms report: `change(form, problem)` on
 * each fox-form-invalid, `change(form, undefined)` once that form is fixed
 * or leaves the page (fox-form-valid). Shared by `formToast` and
 * `ToastFeed` (FOX-86).
 */
export function watchFormProblems(
	host: HTMLElement,
	change: (form: FoxForm, problem: string | undefined) => void,
): void {
	const open = new Set<FoxForm>();
	const closed = (e: Event) => {
		const form = e.target as FoxForm;
		if (open.delete(form)) change(form, undefined);
	};
	host.addEventListener("fox-form-invalid", (e) => {
		const form = e.target as FoxForm;
		if (!open.has(form)) {
			open.add(form);
			// On the form itself: a form that left the page cannot bubble to the host.
			form.addEventListener("fox-form-valid", closed, { once: true });
		}
		change(form, e.detail);
	});
}

/**
 * For a host that shows form problems in a line of its own (<fox-pair>;
 * the tabs' toasts use `ToastFeed`, FOX-86). Keeps the problems `host`'s
 * forms report (`watchFormProblems`) apart from the host's own errors,
 * which a reload may clear. Returns the reader: the newest open problem,
 * or "". `render(fresh)` redraws; `fresh` = a new problem, newer than any
 * error the host shows (the host drops it).
 */
export function formToast(
	host: HTMLElement,
	render: (fresh: boolean) => void,
): () => string {
	/** Open problems by form, oldest first. */
	const open = new Map<FoxForm, string>();
	watchFormProblems(host, (form, problem) => {
		open.delete(form);
		if (problem !== undefined) open.set(form, problem);
		render(problem !== undefined);
	});
	return () => [...open.values()].at(-1) ?? "";
}

/** What a form's `submit` may return: a promise keeps it busy until it settles. */
export type FormSubmit = (data: FormData) => unknown;

/** The label a control is known by: its aria-label, else its <fox-field>'s, else its name. */
function labelOf(c: Control): string {
	return (
		c.getAttribute("aria-label") ??
		c.closest("fox-field")?.getAttribute("label") ??
		c.getAttribute("name") ??
		""
	).trim();
}

/** A required text box holding only spaces counts as empty (the forms always trimmed). */
function blank(c: Control): boolean {
	return isTextBox(c) && c.required && c.value.trim() === "";
}

/** The problem as one sentence: "Title is required"; a control with no label is "This field". */
function say(label: string, text: string): string {
	return `${label || "This field"} ${text}`;
}

/** Why `c` cannot be sent (in English, for the toast), or undefined if it can. */
function problemOf(c: Control): string | undefined {
	if (!c.willValidate) return undefined;
	const v = c.validity;
	const label = labelOf(c);
	if (c instanceof HTMLInputElement) {
		const { min, max, step } = c;
		// Before the empty check: a number box with "-" or "e" reads as "".
		const range =
			v.rangeUnderflow || v.rangeOverflow || v.stepMismatch || v.badInput;
		if (range && min !== "" && max !== "") {
			const whole = c.type === "number" && (step === "" || step === "1");
			return say(
				label,
				`must be ${whole ? "a whole number " : ""}from ${min} to ${max}`,
			);
		}
	}
	if (v.valueMissing || blank(c))
		return c.dataset.missing || say(label, "is required");
	if (v.valid) return undefined;
	if (isTextBox(c) && v.tooShort)
		return say(label, `must be at least ${c.minLength} characters`);
	if (isTextBox(c) && v.tooLong)
		return say(label, `must be at most ${c.maxLength} characters`);
	if (c instanceof HTMLInputElement && v.patternMismatch && c.title)
		return `${label}: ${c.title}`;
	// Anything else in the browser's own words.
	return `${label}: ${c.validationMessage}`;
}

/** Submit buttons: a <button> is one unless its type says otherwise. */
const SUBMIT_BUTTONS = 'button:not([type]), button[type="submit"]';

/**
 * <fox-form> (FOX-61): every submit-type form. Its children go into a native
 * `<form novalidate>` (`form`; put later changes in there). A submit button
 * or Ctrl/⌘+Enter in a text box submits; a plain Enter in a one-line box
 * does not. Before sending it checks every control with the browser's
 * Constraint Validation (required, pattern, min / max, minlength /
 * maxlength; a required box of spaces counts as empty): a control that
 * fails gets `aria-invalid="true"` (framed red by its stylesheet: app.css
 * for native controls, its own css for a shadow element such as
 * fox-multi-select) until it is fixed, the first one takes the focus, and the form fires a bubbling
 * `fox-form-invalid` with the first problem in words for the page's toast
 * (`ToastFeed`, FOX-86);
 * nothing is sent and no browser bubble shows. Otherwise it calls `submit`
 * with the form's FormData (form-associated custom elements included); a
 * promise it returns keeps the form busy: the submit buttons that were on
 * are off until it settles, the one that sent it (clicked, or the default
 * one for Ctrl/⌘+Enter) also `aria-busy` (FOX-84: a spinner), and another
 * submit meanwhile is ignored. A
 * rejection is the host's to show; the form keeps what was typed.
 */
export class FoxForm extends HTMLElement {
	readonly form = el("form", { novalidate: true });
	/** Called with the form's values once every control is valid. */
	submit?: FormSubmit;
	/** Called once a submit's promise settled and the submit buttons are back on: a host that turns them off while nothing is changed does it here. */
	settled?: () => void;
	#built = false;
	#busy = false;
	/** A problem was reported (fox-form-invalid) and a control is still marked. */
	#reported = false;

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.form.append(...this.childNodes);
		this.append(this.form);
		this.form.addEventListener("submit", (e) => {
			e.preventDefault();
			void this.#run(e.submitter);
		});
		this.form.addEventListener("keydown", (e) => this.#key(e));
		const recheck = () => this.#recheck();
		this.form.addEventListener("input", recheck);
		this.form.addEventListener("change", recheck);
		this.form.addEventListener("fox-multi-change", recheck);
	}

	/** Submits as the default submit button would, unless that one is off. */
	#requestSubmit() {
		const go = this.form.querySelector<HTMLButtonElement>(SUBMIT_BUTTONS);
		if (go && !go.disabled) this.form.requestSubmit(go);
	}

	#key(e: KeyboardEvent) {
		if (e.key !== "Enter" || e.defaultPrevented || e.isComposing) return;
		const t = e.target;
		if (!(t instanceof Element) || !isTextBox(t)) return;
		if (e.ctrlKey || e.metaKey) {
			e.preventDefault();
			this.#requestSubmit();
		} else if (t instanceof HTMLInputElement) e.preventDefault();
	}

	#controls(): Control[] {
		return [...this.form.elements].filter(
			(c): c is Control => "validity" in c && "willValidate" in c,
		);
	}

	/** Takes the red frame off every marked control that is fine now. */
	#recheck() {
		// Nothing marked (the usual case): every keystroke costs nothing.
		if (!this.#reported) return;
		let marked = false;
		for (const c of this.#controls())
			if (c.getAttribute("aria-invalid") === "true") {
				if (problemOf(c)) marked = true;
				else c.removeAttribute("aria-invalid");
			}
		// The last frame is gone: the problem the toast shows is old news.
		if (!marked) this.#cleared();
	}

	/**
	 * Left the page (not just moved; a tab switch counts): the red frames
	 * and the reported problem go together, so a form that comes back is
	 * as fresh as a new one and the next submit checks again.
	 */
	disconnectedCallback() {
		queueMicrotask(() => {
			if (this.isConnected) return;
			for (const c of this.#controls()) c.removeAttribute("aria-invalid");
			this.#cleared();
		});
	}

	/** Says the reported problem is gone (fox-form-valid), if one was. */
	#cleared() {
		if (!this.#reported) return;
		this.#reported = false;
		emit(this, "fox-form-valid", null);
	}

	async #run(submitter: HTMLElement | null) {
		if (this.#busy) return;
		const bad: [Control, string][] = [];
		for (const c of this.#controls()) {
			const p = problemOf(c);
			if (p) {
				c.setAttribute("aria-invalid", "true");
				bad.push([c, p]);
			} else c.removeAttribute("aria-invalid");
		}
		if (bad.length) {
			bad[0][0].focus();
			this.#reported = true;
			emit(this, "fox-form-invalid", bad[0][1]);
			return;
		}
		// Marked before, fine now (e.g. fixed without an input event).
		this.#cleared();
		const r = this.submit?.(new FormData(this.form));
		if (!(r instanceof Promise)) return;
		this.#busy = true;
		const off = [
			...this.form.querySelectorAll<HTMLButtonElement>(SUBMIT_BUTTONS),
		].filter((b) => !b.disabled);
		for (const b of off) b.disabled = true;
		// The one that sent it shows busy (FOX-84); the others are only off.
		const busy = off.find((b) => b === submitter);
		busy?.setAttribute("aria-busy", "true");
		try {
			await r;
		} catch {
			// The host showed why; what was typed stays.
		} finally {
			this.#busy = false;
			busy?.removeAttribute("aria-busy");
			for (const b of off) b.disabled = false;
			this.settled?.();
		}
	}
}

customElements.define("fox-form", FoxForm);

declare global {
	interface HTMLElementTagNameMap {
		"fox-form": FoxForm;
	}
	interface HTMLElementEventMap {
		/** The first problem that kept the form from submitting, in words. */
		"fox-form-invalid": CustomEvent<string>;
		/** The reported problem is gone: every marked control is fine again, or the form left the page. */
		"fox-form-valid": CustomEvent<null>;
	}
}
