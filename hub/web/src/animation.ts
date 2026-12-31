/**
 * <fox-animation>: a moving picture that plays over and over: cell pictures
 * shown one after the other, each for its own time (FOX-293), or a motion,
 * pieces moved by numbers (art/motion.md). As it is, the picture alone: a
 * thumbnail. With `controls`, a bar under the picture tells which cell or time
 * point shows and pauses, steps one back or forward (which pauses too) and
 * slows down. It plays only while it is in the page, and starts once all its
 * pictures are there.
 */

import {
	type Animation,
	type ImageAttachment,
	isMotion,
	type MotionImage,
	type PictureLink,
} from "../../../shared/src/index.ts";
import { el, icon, setText } from "./dom.ts";
import { loadMotion, MotionPlayer, readMotion } from "./motion-player.ts";

/** A picture as the page has it: its data, or the hub's address of it (FOX-340). */
export type PagePicture = ImageAttachment | PictureLink;

/** What an <img> shows it from: its address, or a data: URI. */
export const imageSrc = (i: PagePicture) =>
	"url" in i ? i.url : `data:${i.mediaType};base64,${i.data}`;

/** What moves: cells, or a motion. */
export type MovingImage = Animation<PagePicture> | MotionImage<PagePicture>;

/** How many times longer everything takes while Slow is on. */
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

/** Plays cells on an <img>, the way a MotionPlayer plays a motion on a canvas. */
class CellPlayer {
	readonly #cells: Animation<PagePicture>["cells"];
	readonly #img: HTMLImageElement;
	readonly #onkey: (at: number) => void;
	#at = 0;
	#paused = false;
	#rate = 1;
	#timer?: ReturnType<typeof setTimeout>;
	/** When the cell shown is over (performance.now()). */
	#due = 0;
	/** Every different picture, kept so that the browser keeps them decoded. */
	#pictures: HTMLImageElement[] = [];
	#loaded = false;

	constructor(
		cells: Animation<PagePicture>["cells"],
		img: HTMLImageElement,
		onkey: (at: number) => void,
	) {
		this.#cells = cells;
		this.#img = img;
		this.#onkey = onkey;
		this.#show();
		void this.#load();
	}

	get paused() {
		return this.#paused;
	}

	set paused(v: boolean) {
		this.#paused = v;
		this.#show();
	}

	set rate(v: number) {
		this.#rate = v;
		this.#show();
	}

	/** Goes on with the cell it stopped at. */
	start() {
		this.#wait();
	}

	stop() {
		clearTimeout(this.#timer);
	}

	step(by: 1 | -1) {
		this.#paused = true;
		this.#move(by);
	}

	/** One that fails holds up none of the others. */
	async #load() {
		this.#pictures = [...new Set(this.#cells.map(imageSrc))].map((src) =>
			el("img", { src }),
		);
		await Promise.allSettled(this.#pictures.map((p) => p.decode()));
		this.#loaded = true;
		this.#show();
	}

	#move(by: 1 | -1) {
		const n = this.#cells.length;
		this.#at = (this.#at + by + n) % n;
		this.#show();
	}

	/** Draws the cell it is at and, unless paused, waits for the next one. */
	#show() {
		const cell = this.#cells[this.#at];
		this.#img.src = imageSrc(cell);
		this.#onkey(this.#at);
		this.#due = performance.now() + cell.ms * this.#rate;
		this.#wait();
	}

	#wait() {
		clearTimeout(this.#timer);
		if (!this.#paused && this.#loaded && this.#img.isConnected)
			this.#timer = setTimeout(
				() => this.#move(1),
				this.#due - performance.now(),
			);
	}
}

export class FoxAnimation extends HTMLElement {
	/** What plays, the picture's name and the bar: set before it is added. */
	image?: MovingImage;
	alt = "Image";
	controls = false;

	#player?: CellPlayer | MotionPlayer;
	readonly #position = el("span");
	readonly #toggle = iconButton("pause", "Pause", () => {
		if (!this.#player) return;
		this.#player.paused = !this.#player.paused;
		this.#label();
	});

	connectedCallback() {
		if (this.firstChild) {
			// Moved in the page (its surroundings built anew): it goes on.
			this.#player?.start();
			return;
		}
		const { image } = this;
		if (!image) return;
		if (isMotion(image)) {
			const canvas = el("canvas", { role: "img", "aria-label": this.alt });
			this.#build(canvas);
			void this.#load(canvas, image);
			return;
		}
		// A cell shows with the script's change of it, not some frames later.
		const img = el("img", { decoding: "sync", alt: this.alt });
		this.#build(img);
		const { cells } = image;
		this.#player = new CellPlayer(cells, img, (at) =>
			this.#tell(at, cells.length),
		);
	}

	#build(view: HTMLElement) {
		if (!this.controls) view.className = "thumb";
		this.append(view);
		if (this.controls) this.append(this.#bar());
	}

	disconnectedCallback() {
		this.#player?.stop();
	}

	async #load(
		canvas: HTMLCanvasElement,
		{ motion, pictures }: MotionImage<PagePicture>,
	) {
		const src = (name: string) => imageSrc(pictures[name]);
		const loaded = await ("url" in motion
			? loadMotion(motion.url, src)
			: readMotion(
					new TextDecoder().decode(Uint8Array.fromBase64(motion.data)),
					src,
				));
		const { width, height, keys } = loaded.motion;
		if (this.controls) {
			canvas.style.width = `${width}px`;
			canvas.style.aspectRatio = `${width} / ${height}`;
		}
		const player = new MotionPlayer(loaded, {
			canvas,
			whole: true,
			onkey: (key) => this.#tell(key, keys.length),
		});
		this.#player = player;
		this.#tell(player.key, keys.length);
		this.#label();
		if (this.isConnected) player.start();
	}

	#bar() {
		const slow = el(
			"button.small",
			{ type: "button", "aria-pressed": "false" },
			"Slow",
		);
		slow.onclick = () => {
			if (!this.#player) return;
			const on = slow.getAttribute("aria-pressed") === "false";
			slow.setAttribute("aria-pressed", String(on));
			this.#player.rate = on ? SLOW : 1;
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
		this.#player?.step(by);
		this.#label();
	}

	#tell(at: number, of: number) {
		setText(this.#position, `Frame ${at + 1} of ${of}`);
	}

	/** What the middle button does next. */
	#label() {
		const label = this.#player?.paused ? "Play" : "Pause";
		if (this.#toggle.title === label) return;
		this.#toggle.title = label;
		this.#toggle.setAttribute("aria-label", label);
		this.#toggle.replaceChildren(icon(label.toLowerCase()));
	}
}

customElements.define("fox-animation", FoxAnimation);

declare global {
	interface HTMLElementTagNameMap {
		"fox-animation": FoxAnimation;
	}
}
