import type { DeviceConn, RunnerId } from "../../../shared/src/index.ts";
import { el, reconcile, setText, showText } from "./dom.ts";
import { formText, formToast } from "./form.ts";

/** What `pair` resolves to: the code to show, then the runner key once that runner confirmed it. */
export interface PairStart {
	code: string;
	done: Promise<string>;
}

/** detail of the `fox-paired` event. */
export interface PairedDetail {
	pub: string;
	/** The runner it paired with. */
	runner: RunnerId;
}

/**
 * <fox-pair>: the pairing card (the unpaired page's, for any online runner;
 * the Runner tab's for any runner, FOX-59). Names the device, starts pairing, shows
 * the 8-character code to type on that runner's machine and waits for it.
 * The host passes `pair` (the connection's pairing call, pinning the key
 * included) down. Which runner: the unpaired page calls `statusChanged` and
 * the card picks among the online ones itself; the Runner tab sets `runner`,
 * `runnerName` and `online` for the one it was opened for. When the runner
 * confirms, it fires `fox-paired` ({pub, runner}) and returns to the form
 * for the next time. `cancel()` takes back a pairing under way.
 *
 * The form is built once: an `online` change only flips the button and the
 * offline line, so the name being typed and the focus stay.
 */
export class FoxPair extends HTMLElement {
	pair?: (name: string, signal: AbortSignal) => Promise<PairStart>;
	#runner: RunnerId = "";
	#runnerName = "";
	#online = false;
	#code?: string;
	#attempt?: AbortController;
	#error = "";
	/** The name field's problem (formToast), shown where #error goes. */
	readonly #formProblem = formToast(this, (fresh) => {
		if (fresh) this.#error = "";
		this.#render();
	});
	#built = false;
	readonly #name = el("input", {
		name: "name",
		value: /Mobi|Android/.test(navigator.userAgent) ? "Phone" : "Computer",
		maxlength: "64",
	});
	readonly #start = el("button.primary", { type: "submit" }, "Pair");
	/** Which runner, when more than one is online (FOX-106). */
	readonly #pick = el("select", { name: "runner" });
	readonly #pickField = el("fox-field", { label: "Runner " }, this.#pick);
	#choices: { id: RunnerId; name: string }[] = [];
	readonly #pairForm = el(
		"fox-form",
		{},
		this.#pickField,
		el("fox-field", { label: "Device name " }, this.#name),
		this.#start,
	);
	readonly #offline = el("p.bad");
	readonly #formError = el("p.bad");
	readonly #title = el("h2");
	readonly #where = el("span");
	readonly #typeOn = el("li");
	readonly #form = el(
		"section.card",
		{},
		this.#title,
		el(
			"ol",
			{},
			el(
				"li",
				{},
				"In a terminal on ",
				this.#where,
				", run ",
				el("code", {}, "fox-runner pair"),
			),
			el("li", {}, "Name this device and press Pair"),
			this.#typeOn,
		),
		this.#pairForm,
		this.#offline,
		this.#formError,
	);
	readonly #codeText = el("div.code");
	readonly #codeError = el("p.bad");
	readonly #codeTitle = el("h2");
	readonly #codeWait = el("p");
	readonly #waiting = el(
		"section.card",
		{},
		this.#codeTitle,
		this.#codeText,
		this.#codeWait,
		this.#codeError,
	);

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		// Not awaited: the card turns into the code at once, and the button's
		// state is the online flag's (#render).
		this.#pairForm.submit = (d) => {
			void this.#pair(formText(d, "name").trim() || "browser");
		};
		this.#pick.onchange = () => {
			const c = this.#choices.find((x) => x.id === this.#pick.value);
			if (!c) return;
			this.#runner = c.id;
			this.#runnerName = c.name;
			this.#render();
		};
		this.#render();
	}

	/**
	 * The unpaired page's card, on every connection status change: any online
	 * runner may be picked, the first in the owner's order at first; the picked
	 * one stays while it is online.
	 */
	statusChanged(c: DeviceConn) {
		const up = c.order.filter((id) => c.isOnline(id));
		this.#setChoices(up.map((id) => ({ id, name: c.nameOf(id) })));
		const id = up.includes(this.#runner) ? this.#runner : up[0];
		if (id) {
			this.runner = id;
			this.runnerName = c.nameOf(id);
		}
		this.online = id !== undefined;
	}

	/**
	 * The runners it may pair with (online, in the owner's order): a
	 * 「Runner」 select shows when there is more than one.
	 */
	#setChoices(c: { id: RunnerId; name: string }[]) {
		if (JSON.stringify(c) === JSON.stringify(this.#choices)) return;
		this.#choices = c;
		reconcile(
			this.#pick,
			c.map((x) => el("option", { value: x.id }, x.name)),
		);
		this.#pick.value = this.#runner;
		this.#render();
	}

	/** The name of the runner it pairs with, as the host shows it. */
	set runnerName(v: string) {
		this.#runnerName = v;
		this.#render();
	}

	/** The runner this card pairs with. */
	set runner(v: RunnerId) {
		this.#runner = v;
		this.#pick.value = v;
		this.#render();
	}
	get runner(): RunnerId {
		return this.#runner;
	}

	/** The runner is online (the hub offered its key): pairing can start. */
	set online(v: boolean) {
		if (v === this.#online) return;
		this.#online = v;
		this.#render();
	}
	get online(): boolean {
		return this.#online;
	}

	async #pair(name: string) {
		if (!this.pair || this.#attempt) return;
		const attempt = new AbortController();
		this.#attempt = attempt;
		this.#error = "";
		try {
			const { code, done } = await this.pair(name, attempt.signal);
			if (this.#attempt === attempt) this.#code = code;
			this.#render();
			const pub = await done;
			this.#reset();
			this.dispatchEvent(
				new CustomEvent<PairedDetail>("fox-paired", {
					detail: { pub, runner: this.#runner },
					bubbles: true,
				}),
			);
		} catch (e) {
			if (this.#attempt !== attempt) return;
			this.#reset(`Pairing failed: ${(e as Error).message}`);
		}
	}

	cancel() {
		this.#attempt?.abort();
		this.#reset();
	}

	#reset(error = "") {
		this.#attempt = undefined;
		this.#code = undefined;
		this.#error = error;
		this.#render();
	}

	#render() {
		if (!this.#built) return;
		const who = this.#runnerName || "the runner";
		this.#pickField.hidden = this.#choices.length < 2;
		setText(this.#title, `This browser is not paired with ${who} yet`);
		setText(this.#where, who);
		setText(
			this.#typeOn,
			`The page shows an 8-character code: type it on ${who}`,
		);
		setText(
			this.#offline,
			`${who} is offline: the runner is not connected to the hub, or not approved below yet.`,
		);
		setText(this.#codeTitle, `Type this code on ${who}`);
		setText(
			this.#codeWait,
			`Waiting for ${who} to confirm… (the terminal asks for the "Code shown in the browser")`,
		);
		const code = this.#code;
		const card = code === undefined ? this.#form : this.#waiting;
		if (this.firstElementChild !== card || this.childElementCount !== 1)
			this.replaceChildren(card);
		if (code !== undefined) {
			this.#codeText.textContent = `${code.slice(0, 4)} ${code.slice(4)}`;
			this.#codeError.textContent = this.#error;
			this.#codeError.hidden = !this.#error;
			return;
		}
		this.#start.disabled = !this.#online;
		this.#offline.hidden = this.#online;
		showText(this.#formError, this.#error || this.#formProblem());
	}
}

customElements.define("fox-pair", FoxPair);

declare global {
	interface HTMLElementTagNameMap {
		"fox-pair": FoxPair;
	}
	interface HTMLElementEventMap {
		"fox-paired": CustomEvent<PairedDetail>;
	}
}
