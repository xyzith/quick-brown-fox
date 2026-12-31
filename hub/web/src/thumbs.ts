/**
 * <fox-thumbs>: a row of image thumbnails (FOX-15), for a user message,
 * a tool result or the chat box's attachments. Images are data: URIs of a
 * listed media type (view.ts / imageProblem checked them), which make no
 * request, or a ticket's pictures at the hub's own addresses (FOX-340). A click shows the image big in a <dialog>; Esc or a click closes
 * it. With `removable`, each thumbnail has a remove button (an x icon) that fires `fox-thumb-remove`
 * with its index. With `numbered`, each shows its number, from `first` (1): "Image"
 * for pictures the owner picks from by it (FOX-176), "Comparison" for ones only
 * to compare with, which say so on the thumbnail (FOX-218). An animation
 * (FOX-293) or a motion plays in its thumbnail, and big with controls (<fox-animation>).
 */

import { imageSrc, type MovingImage, type PagePicture } from "./animation.ts";
import { el, icon, reconcile } from "./dom.ts";
import type { ChatImage } from "./view.ts";

/** What a ticket shows: a picture, or one that moves. */
type Picture = PagePicture | MovingImage;
type Shown = ChatImage | Picture;

/** The element that shows `img`: `big`, or as a thumbnail. */
const viewOf = (img: Picture, big = false) =>
	"cells" in img || "motion" in img
		? Object.assign(el("fox-animation"), { image: img, controls: big })
		: el(big ? "img" : "img.thumb", { src: imageSrc(img), alt: "Image" });

export class FoxThumbs extends HTMLElement {
	#images: Shown[] = [];
	#removable = false;
	#numbered?: "Image" | "Comparison";
	#first = 1;
	/** Built nodes by image, so a change keeps the others (and their focus). */
	#nodes = new WeakMap<Shown, HTMLElement>();

	set images(v: Shown[]) {
		this.#images = v;
		this.#render();
	}
	set removable(v: boolean) {
		this.#removable = v;
		this.#nodes = new WeakMap();
		this.#render();
	}

	set numbered(v: "Image" | "Comparison") {
		this.#numbered = v;
		this.#nodes = new WeakMap();
		this.#render();
	}

	/** The first image's number (FOX-292: a resource's share of a round). */
	set first(v: number) {
		this.#first = v;
		this.#nodes = new WeakMap();
		this.#render();
	}

	#render() {
		this.hidden = !this.#images.length;
		reconcile(
			this,
			this.#images.map((img) => {
				let n = this.#nodes.get(img);
				if (!n) {
					n = this.#build(img);
					this.#nodes.set(img, n);
				}
				return n;
			}),
		);
	}

	#build(img: Shown): HTMLElement {
		if ("omitted" in img) return el("span.thumb-omitted", {}, "Image left out");
		const thumb = viewOf(img);
		thumb.onclick = () => this.#show(img);
		if (this.#numbered) {
			const n = this.#images.indexOf(img) + this.#first;
			thumb.alt = `${this.#numbered} ${n}`;
			return el(
				"span.thumb-box",
				{},
				thumb,
				el(
					"span.thumb-number",
					{},
					this.#numbered === "Image" ? String(n) : thumb.alt,
				),
			);
		}
		if (!this.#removable) return thumb;
		const remove = el(
			"button.remove.icon",
			{
				type: "button",
				title: "Remove this image",
				"aria-label": "Remove this image",
			},
			icon("x"),
		);
		remove.onclick = () =>
			this.dispatchEvent(
				new CustomEvent<number>("fox-thumb-remove", {
					detail: this.#images.indexOf(img),
					bubbles: true,
				}),
			);
		return el("span.thumb-box", {}, thumb, remove);
	}

	#show(img: Picture) {
		const dialog = el("dialog.lightbox", {}, viewOf(img, true));
		dialog.onclick = () => dialog.close();
		dialog.onclose = () => dialog.remove();
		document.body.append(dialog);
		dialog.showModal();
	}
}

customElements.define("fox-thumbs", FoxThumbs);

declare global {
	interface HTMLElementTagNameMap {
		"fox-thumbs": FoxThumbs;
	}
	interface HTMLElementEventMap {
		"fox-thumb-remove": CustomEvent<number>;
	}
}
