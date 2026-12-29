/**
 * <fox-animation>: a frame-by-frame animation (FOX-293), cell pictures shown
 * one after the other, each for its own time, over and over. As it is, the
 * picture alone: a thumbnail. With `controls`, a bar under the picture tells
 * which cell shows and pauses, steps one cell back or forward (which pauses
 * too) and slows down. It plays only while it is in the page.
 */

import type { Animation, ImageAttachment } from "../../../shared/src/index.ts";
import { el, icon, setText } from "./dom.ts";

/** The picture as a data: URI. */
export const imageSrc = (i: ImageAttachment) =>
	`data:${i.mediaType};base64,${i.data}`;

/** How many times longer each cell shows while Slow is on. */
const SLOW = 4;

const iconButton = (name: string, label: string, onclick: () => void) =>
	Object.assign(
		el(
			"button.icon",
			{ type: "button", title: label, "aria-label": label },
			icon(name),
		),
		{ onclick },
	);

export class FoxAnimation extends HTMLElement {
	/** The pictures, the picture's name and the bar: set before it is added. */
	cells: Animation["cells"] = [];
	alt = "Image";
	controls = false;

	#at = 0;
	#paused = false;
	#slow = false;
	#timer?: ReturnType<typeof setTimeout>;
	/** When the cell shown is over (performance.now()). */
	#due = 0;
	readonly #img = el("img");
	readonly #position = el("span");
	readonly #toggle = iconButton("pause", "Pause", () => {
		this.#paused = !this.#paused;
		this.#show();
	});

	connectedCallback() {
		if (!this.firstChild) {
			this.#img.alt = this.alt;
			if (!this.controls) this.#img.className = "thumb";
			this.append(this.#img);
			if (this.controls) this.append(this.#bar());
			this.#show();
		}
		// Moved in the page (its surroundings built anew): the cell goes on.
		else this.#wait();
	}

	disconnectedCallback() {
		clearTimeout(this.#timer);
	}

	#bar() {
		const slow = el(
			"button.small",
			{ type: "button", "aria-pressed": "false" },
			"Slow",
		);
		slow.onclick = () => {
			this.#slow = !this.#slow;
			slow.setAttribute("aria-pressed", String(this.#slow));
			this.#show();
		};
		const bar = el(
			"div.animation-bar",
			{},
			iconButton("chevron-left", "Previous frame", () => this.#step(-1)),
			this.#toggle,
			iconButton("chevron-right", "Next frame", () => this.#step(1)),
			slow,
			this.#position,
		);
		// Its clicks are its own: one anywhere else closes the big picture.
		bar.onclick = (e) => e.stopPropagation();
		return bar;
	}

	#step(by: 1 | -1) {
		this.#paused = true;
		this.#move(by);
	}

	#move(by: 1 | -1) {
		const n = this.cells.length;
		this.#at = (this.#at + by + n) % n;
		this.#show();
	}

	/** Draws the cell it is at and, unless paused, waits for the next one. */
	#show() {
		const cell = this.cells[this.#at];
		this.#img.src = imageSrc(cell);
		setText(this.#position, `Frame ${this.#at + 1} of ${this.cells.length}`);
		const label = this.#paused ? "Play" : "Pause";
		if (this.#toggle.title !== label) {
			this.#toggle.title = label;
			this.#toggle.setAttribute("aria-label", label);
			this.#toggle.replaceChildren(icon(label.toLowerCase()));
		}
		this.#due = performance.now() + cell.ms * (this.#slow ? SLOW : 1);
		this.#wait();
	}

	#wait() {
		clearTimeout(this.#timer);
		if (!this.#paused)
			this.#timer = setTimeout(
				() => this.#move(1),
				this.#due - performance.now(),
			);
	}
}

customElements.define("fox-animation", FoxAnimation);

declare global {
	interface HTMLElementTagNameMap {
		"fox-animation": FoxAnimation;
	}
}
