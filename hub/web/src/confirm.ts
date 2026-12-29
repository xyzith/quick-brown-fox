import { busyUntil, el, icon, request, setText } from "./dom.ts";

/**
 * <fox-confirm label="封存" confirm="確認封存" cancel="取消" variant="danger" small icon="trash-2" note="…">:
 * a button that asks before it acts (FOX-91). Pressed, it turns into the
 * confirm and cancel buttons (with `note`, if set, saying what confirming
 * does; FOX-102), focus on confirm; cancel, Esc or focus leaving
 * the two turns it back (focus back on the trigger for cancel and Esc). The
 * confirm fires `fox-confirm` with `request`: the listener hands its promise
 * back with `answer`, and the confirm button shows busy (FOX-84) until it
 * settles, cancel off meanwhile; then it is the trigger again. With `icon`
 * the trigger shows only that icon, `label` being its name (FOX-303).
 *
 * Light DOM: the three are native buttons drawn by app.css's button block,
 * which a shadow root would not reach.
 */
export class FoxConfirm extends HTMLElement {
	static observedAttributes = [
		"label",
		"confirm",
		"cancel",
		"variant",
		"small",
		"icon",
		"note",
	];
	#built = false;
	#asking = false;
	#busy = false;
	// Not submit buttons: it may stand in a form.
	readonly #ask = el("button", { type: "button" });
	readonly #yes = el("button", { type: "button" });
	readonly #no = el("button", { type: "button" });
	readonly #note = el("span.confirm-note");

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.#ask.onclick = () => this.#setAsking(true);
		// The two show where the trigger was (left or right aligned): the
		// second click of a double click on the trigger lands on one of them,
		// and the focused confirm gets a held key's repeats. None of these is
		// an answer.
		this.#no.onclick = (e) => {
			if (e.detail <= 1) this.#cancel();
		};
		this.#yes.onclick = (e) => {
			if (e.detail <= 1) void this.#run(request(this, "fox-confirm", null));
		};
		this.#yes.addEventListener("keydown", (e) => {
			if (e.repeat) e.preventDefault();
		});
		this.addEventListener("keydown", (e) => {
			if (e.key !== "Escape" || !this.#asking || this.#busy) return;
			e.preventDefault();
			this.#cancel();
		});
		this.addEventListener("focusout", (e) => {
			const to = e.relatedTarget;
			if (this.#busy || to === this.#yes || to === this.#no) return;
			this.#setAsking(false);
		});
		this.#sync();
		this.replaceChildren(this.#ask, this.#yes, this.#no, this.#note);
	}

	attributeChangedCallback() {
		this.#sync();
	}

	/** Back to the trigger, unless the confirmed work is still out. */
	reset() {
		this.#setAsking(false);
	}

	/**
	 * Shows the confirm button busy until `work` settles, as if it had been
	 * pressed: for a copy rebuilt while its request is out (FOX-84).
	 */
	wait(work: Promise<unknown>) {
		void this.#run(work);
	}

	async #run(work: Promise<unknown>) {
		if (this.#busy) return;
		// Pressed here (not a rebuilt copy's wait): the focus is ours to give back.
		const mine = this.contains(document.activeElement);
		// No focus move: a rebuilt copy (wait) must not take it.
		this.#busy = true;
		this.#asking = true;
		this.#sync();
		this.#no.disabled = true;
		try {
			await busyUntil(this.#yes, work);
		} catch {
			// The listener shows its own error.
		} finally {
			this.#no.disabled = false;
			this.#busy = false;
			this.#setAsking(false);
			// The confirm went off or away: the focus comes back to the trigger.
			const at = document.activeElement;
			if (mine && (!at || at === document.body || at === this.#yes))
				this.#ask.focus();
		}
	}

	#cancel() {
		this.#setAsking(false);
		this.#ask.focus();
	}

	#setAsking(on: boolean) {
		if (this.#busy || this.#asking === on) return;
		this.#asking = on;
		// Focus first: hiding the focused trigger, then focusing, would
		// blur it with nowhere to go, which reads as focus leaving.
		if (on) {
			this.#yes.hidden = false;
			this.#yes.focus();
		}
		this.#sync();
	}

	#sync() {
		const small = this.hasAttribute("small");
		const variant = this.getAttribute("variant");
		const iconName = this.getAttribute("icon");
		const label = this.getAttribute("label") ?? "";
		this.#no.className = small ? "small" : "";
		this.#ask.className = [small && "small", iconName && "icon"]
			.filter(Boolean)
			.join(" ");
		this.#yes.className = [small && "small", variant].filter(Boolean).join(" ");
		if (iconName) {
			this.#ask.ariaLabel = label;
			this.#ask.replaceChildren(icon(iconName));
		} else setText(this.#ask, label);
		setText(this.#yes, this.getAttribute("confirm") ?? "");
		setText(this.#no, this.getAttribute("cancel") ?? "Cancel");
		this.#ask.hidden = this.#asking;
		this.#yes.hidden = this.#no.hidden = !this.#asking;
		const note = this.getAttribute("note") ?? "";
		setText(this.#note, note);
		this.#note.hidden = !this.#asking || !note;
	}
}

customElements.define("fox-confirm", FoxConfirm);

declare global {
	interface HTMLElementTagNameMap {
		"fox-confirm": FoxConfirm;
	}
	interface HTMLElementEventMap {
		"fox-confirm": CustomEvent<null>;
	}
}
