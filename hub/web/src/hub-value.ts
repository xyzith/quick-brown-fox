/**
 * An input that shows a value of the hub or runner and can be edited
 * (FOX-303): it knows what it was last told, so an untouched box follows
 * later news and an edited one keeps what is typed. A checkbox's value is
 * "true" or "false".
 */
export class HubValue {
	#hubs: string;

	constructor(readonly box: HTMLInputElement) {
		this.#hubs = this.value;
	}

	get value(): string {
		return this.box.type === "checkbox"
			? String(this.box.checked)
			: this.box.value.trim();
	}

	/** The value there is now; the box takes it unless it was edited. */
	follow(hubs: string) {
		if (hubs === this.#hubs) return;
		if (!this.#edited()) {
			if (this.box.type === "checkbox") this.box.checked = hubs === "true";
			else this.box.value = hubs;
		}
		this.#hubs = hubs;
	}

	/** There is something to save; never in a box that is off. */
	get changed(): boolean {
		return !this.box.disabled && this.#edited();
	}

	#edited(): boolean {
		// A number box holding "-" or "e" reads as "".
		if (this.box.validity.badInput) return true;
		const v = this.value;
		if (this.box.type === "number" && v !== "" && this.#hubs !== "")
			return Number(v) !== Number(this.#hubs);
		return v !== this.#hubs;
	}
}
