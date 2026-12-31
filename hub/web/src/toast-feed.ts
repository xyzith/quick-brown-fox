import { el } from "./dom.ts";
import { type FoxForm, watchFormProblems } from "./form.ts";
import type { ToastTone } from "./toast.ts";
import "./toast.ts";

/** A button next to a message (FOX-344). */
export interface ToastAction {
	label: string;
	run: () => void;
}

/** One message the toast may show, until replaced or dismissed. */
interface Entry {
	text: string;
	/** The owner pressed dismiss while it showed. */
	dismissed: boolean;
	tone: ToastTone;
	action?: ToastAction;
}

const entry = (text: string, tone: ToastTone = "bad"): Entry => ({
	text,
	dismissed: false,
	tone,
});

/** How long a success stays (FOX-205). */
const SUCCESS_MS = 2_000;

/**
 * A tab's toast and where its messages come from (FOX-86; it replaces
 * FOX-61's formToast). The host puts `toast` in itself and reports its own
 * messages; the forms inside it report theirs by event. Shown, first one
 * not dismissed:
 * - "Reconnecting…" while the page's link to the hub is down
 *   (`reconnecting`, FOX-276): it covers the rest;
 * 0. how the last small action ended (`outcome`, FOX-205): it covers the
 *    messages below, which show again after it. A success goes by itself
 *    after `SUCCESS_MS`; a failure stays until dismissed or the next
 *    action. A newer error or form problem drops either;
 * 1. the newest action's error (`error`; "" clears it, as the host's next
 *    success or reload does), dropped when a form reports a new problem;
 * 2. the open form problems, newest first: each `fox-form-invalid` until
 *    its form is fixed or leaves the page (`fox-form-valid`);
 * 3. a background load's failure (`failure`; "" clears it), which never
 *    hides what the owner is fixing; also a failed Make draft (FOX-295),
 *    which has to outlive the reloads that clear `error`.
 * Dismiss hides only the message it showed; the same problem reported again (a
 * form submitted again and still invalid, a reload failing again) shows
 * again.
 */
export class ToastFeed {
	readonly toast = el("fox-toast");
	#link = entry("");
	#outcome = entry("");
	#error = entry("");
	#failure = entry("");
	/** Open problems by form, oldest first. */
	readonly #forms = new Map<FoxForm, Entry>();
	/** The entry the toast shows now. */
	#shown?: Entry;

	constructor(host: HTMLElement) {
		this.#render();
		watchFormProblems(host, (form, problem) => {
			this.#forms.delete(form);
			if (problem !== undefined) {
				this.#forms.set(form, entry(problem));
				// Newer than any action error: that one is old news.
				this.#error = entry("");
				this.#outcome = entry("");
			}
			this.#render();
		});
		this.toast.addEventListener("fox-toast-dismiss", () => {
			if (this.#shown) this.#shown.dismissed = true;
			this.#render();
		});
		this.toast.addEventListener("fox-toast-action", () =>
			this.#shown?.action?.run(),
		);
	}

	/** The newest action's error ("" = it succeeded, or the host reloaded fine), with a button for what to do about it. */
	error(text: string, action?: ToastAction) {
		this.#error = { ...entry(text), action };
		// A "" (often a reload) must not cut a success short.
		if (text || this.#outcome.tone === "bad") this.#outcome = entry("");
		this.#render();
	}

	/** How an action that leaves the other messages alone ended. */
	outcome(text: string, tone: ToastTone) {
		const o = entry(text, tone);
		this.#outcome = o;
		this.#render();
		if (tone === "good")
			setTimeout(() => {
				o.dismissed = true;
				this.#render();
			}, SUCCESS_MS);
	}

	/** A background load's or a Make draft's failure ("" = it loaded, or tried again). */
	failure(text: string) {
		this.#failure = entry(text);
		this.#render();
	}

	/** The page's link to the hub is down (true), or back. */
	reconnecting(on: boolean) {
		// Told again while still down: a dismissed one stays away.
		if (on === Boolean(this.#link.text)) return;
		this.#link = entry(on ? "Reconnecting…" : "", "info");
		this.#render();
	}

	#render() {
		const open = [
			this.#link,
			this.#outcome,
			this.#error,
			...[...this.#forms.values()].reverse(),
			this.#failure,
		];
		this.#shown = open.find((e) => e.text && !e.dismissed);
		this.toast.tone = this.#shown?.tone ?? "bad";
		this.toast.action = this.#shown?.action?.label ?? "";
		this.toast.message = this.#shown?.text ?? "";
	}
}
