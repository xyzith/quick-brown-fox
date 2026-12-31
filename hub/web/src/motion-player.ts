/**
 * Plays a motion (art/motion.md) on a canvas: piece pictures, and for each time
 * point where their points are. It knows nothing of what it shows; all of that
 * is in the motion's data. It draws only when the picture changes: never while
 * a key holds, while the canvas has no size on the page, or in a background
 * tab, where the motion stands still and later goes on from there.
 */

import {
	type Motion,
	type MotionLayer,
	parseMotion,
	restKey,
} from "../../../shared/src/index.ts";
import { el } from "./dom.ts";
import { canMove, type Drawn, type Piece, painter } from "./motion-gl.ts";

/** A motion with its pictures loaded: ready to draw. */
export interface LoadedMotion {
	motion: Motion;
	pieces: Map<string, Piece>;
}

/** Loads the motion whose JSON is at `url` and its pictures, each from where `src` says. */
export async function loadMotion(
	url: string,
	src: (name: string) => string,
): Promise<LoadedMotion> {
	const r = await fetch(url);
	if (!r.ok) throw new Error(`Motion: ${url} answered ${r.status}`);
	return readMotion(await r.text(), src);
}

/** Loads the pictures of the motion whose JSON is `text`, each from where `src` says. */
export async function readMotion(
	text: string,
	src: (name: string) => string,
): Promise<LoadedMotion> {
	const motion = parseMotion(text);
	const pieces = await Promise.all(
		Object.entries(motion.pictures).map(
			async ([name, { points, triangles }]): Promise<[string, Piece]> => {
				const img = el("img", { src: src(name) });
				await img.decode();
				const { naturalWidth: w, naturalHeight: h } = img;
				return [
					name,
					{
						img,
						points: new Float32Array(points ?? [0, 0, w, 0, 0, h, w, h]),
						triangles: new Uint16Array(triangles ?? [0, 1, 2, 1, 3, 2]),
					},
				];
			},
		),
	);
	return { motion, pieces: new Map(pieces) };
}

const mix = (a: number, b: number, share: number) => a + (b - a) * share;

/**
 * The layers of `from`, `share` (0 to 1) of the way to where `to` has the same
 * pictures: the first of a name goes to the first, the second to the second. A
 * layer the other does not have stays as it is, and a new one is not there yet.
 */
function layersBetween(
	{ motion, pieces }: LoadedMotion,
	from: string,
	to: string,
	share: number,
): Drawn[] {
	const others = share > 0 ? [...motion.frames[to]] : [];
	return motion.frames[from].map((layer: MotionLayer): Drawn => {
		const piece = pieces.get(layer.picture) as Piece;
		const alpha = layer.alpha ?? 1;
		const i = others.findIndex((o) => o.picture === layer.picture);
		if (i < 0) return { piece, to: layer.to, alpha };
		const [other] = others.splice(i, 1);
		const start = layer.to ?? piece.points;
		const end = other.to ?? piece.points;
		return {
			piece,
			to:
				start === end
					? layer.to
					: Float32Array.from(start, (v, j) => mix(v, end[j], share)),
			alpha: mix(alpha, other.alpha ?? 1, share),
		};
	});
}

interface PlayerOptions {
	/** Every key from the first to the last, over and over, whatever its loop says. */
	whole?: boolean;
	/** Only the key it rests on. */
	still?: boolean;
	/** How often its loop plays; none = without end. */
	rounds?: number;
	/** Another key than before shows. */
	onkey?(key: number): void;
	/** The rounds are over: it holds the last picture. */
	onend?(): void;
	/** Drawn on; a new one if there is none yet. */
	canvas?: HTMLCanvasElement;
}

/** Longer than this behind (the machine slept), it does not make up for it. */
const LATE_MS = 1000;

export class MotionPlayer {
	/** What it draws on: size and place are the page's. */
	readonly canvas: HTMLCanvasElement;
	readonly #loaded: LoadedMotion;
	readonly #options: PlayerOptions;
	/** The keys that repeat, as in the data; all of them for a `whole` one. */
	readonly #loop: Motion["loop"];
	readonly #context: ImageBitmapRenderingContext | null;
	readonly #sizes = new ResizeObserver(([entry]) => {
		const [box] = entry.devicePixelContentBoxSize;
		this.#sized(box.inlineSize, box.blockSize);
	});

	/** The key it is at, and for how long already in the motion's own time. */
	#at: number;
	#elapsed = 0;
	/** When `#elapsed` was so (performance.now()), while the time runs. */
	#since?: number;
	#rate = 1;
	#round = 1;
	#paused = false;
	#over = false;
	/** What `finish` waits for. */
	#finished?: PromiseWithResolvers<void>;
	/** Undefined while it is not on the page. */
	#onPage?: AbortController;
	#timer?: ReturnType<typeof setTimeout>;
	#frame?: number;
	/** It has a size on the page. */
	#seen = false;
	/** What the canvas shows, to draw nothing twice. */
	#shows = "";

	constructor(loaded: LoadedMotion, options: PlayerOptions = {}) {
		this.#loaded = loaded;
		this.#options = options;
		const { keys, loop } = loaded.motion;
		this.#loop = options.whole ? [0, keys.length] : loop;
		this.canvas = options.canvas ?? el("canvas");
		this.#context = this.canvas.getContext("bitmaprenderer");
		const still = options.still || !canMove();
		this.#paused = still;
		this.#at = still ? restKey(loaded.motion) : 0;
	}

	get key() {
		return this.#at;
	}

	get paused() {
		return this.#paused;
	}

	set paused(v: boolean) {
		this.#stop();
		this.#paused = v;
		this.#run();
	}

	/** 1 = the time the data says, 4 = four times as long. */
	set rate(v: number) {
		this.#stop();
		this.#rate = v;
		this.#run();
	}

	/** Goes on, once the canvas is on the page: draws at once. */
	start() {
		if (this.#onPage) return;
		this.#onPage = new AbortController();
		document.addEventListener(
			"visibilitychange",
			() => {
				this.#stop();
				this.#run();
			},
			{ signal: this.#onPage.signal },
		);
		this.#sizes.observe(this.canvas, { box: "device-pixel-content-box" });
		// The observer tells the exact size, but only with the next frame.
		const { clientWidth, clientHeight } = this.canvas;
		this.#sized(
			Math.round(clientWidth * devicePixelRatio),
			Math.round(clientHeight * devicePixelRatio),
		);
	}

	/** Stands still and keeps nothing on the graphics card until the next start. */
	stop() {
		this.#stop();
		this.#onPage?.abort();
		this.#onPage = undefined;
		this.#sizes.disconnect();
		painter().free(this.#loaded.pieces.values());
		this.#finished?.resolve();
	}

	/** Pauses at the key `by` further, exactly as the data has it. */
	step(by: 1 | -1) {
		this.#stop();
		this.#paused = true;
		const n = this.#loaded.motion.keys.length;
		this.#go((this.#at + by + n) % n);
		this.#run();
	}

	/**
	 * Leaves its loop now: plays the keys after it, from the one that looks like
	 * the picture on screen if there is one. Says how long that takes and when it
	 * is over; it takes no time when nothing comes after the loop.
	 */
	finish(): { ms: number; over: Promise<void> } {
		const { keys } = this.#loaded.motion;
		const after = this.#loop?.[1] ?? keys.length;
		if (after === keys.length || !this.#onPage)
			return { ms: 0, over: Promise.resolve() };
		if (!this.#finished) {
			this.#stop();
			this.#finished = Promise.withResolvers();
			const { frame } = keys[this.#at];
			const same = keys.findIndex((k, i) => i >= after && k.frame === frame);
			this.#over = false;
			this.#go(same < 0 ? after : same);
			this.#run();
		}
		return {
			ms: keys.slice(this.#at).reduce((sum, { ms }) => sum + ms, 0),
			over: this.#finished.promise,
		};
	}

	#sized(width: number, height: number) {
		this.#stop();
		this.#seen = width > 0 && height > 0;
		const { canvas } = this;
		if (this.#seen && (canvas.width !== width || canvas.height !== height)) {
			canvas.width = width;
			canvas.height = height;
			this.#shows = ""; // that emptied it
		}
		this.#run();
	}

	#go(key: number) {
		this.#at = key;
		this.#elapsed = 0;
		this.#options.onkey?.(key);
	}

	/** The key after this one; none after the last of a motion that plays once. */
	#next(): number | undefined {
		const { keys } = this.#loaded.motion;
		const loop = this.#loop;
		const next = this.#at + 1;
		if (loop && next === loop[1] && !this.#finished) return loop[0];
		return next < keys.length ? next : undefined;
	}

	/** Holds the time. */
	#stop() {
		clearTimeout(this.#timer);
		if (this.#frame !== undefined) cancelAnimationFrame(this.#frame);
		this.#frame = undefined;
		if (this.#since === undefined) return;
		this.#elapsed += (performance.now() - this.#since) / this.#rate;
		this.#since = undefined;
	}

	/** Draws what is to show now, if anyone can see it, and waits for the next change. */
	#run = () => {
		if (!this.#onPage || !this.#seen || document.hidden) {
			// Nobody sees how it ends: whoever waits for that goes on.
			this.#finished?.resolve();
			return;
		}
		const { keys } = this.#loaded.motion;
		const loop = this.#loop;
		const now = performance.now();
		if (this.#since !== undefined)
			this.#elapsed += (now - this.#since) / this.#rate;
		if (this.#paused || this.#over) {
			this.#since = undefined;
			return this.#draw();
		}
		this.#since = now;
		while (this.#elapsed >= keys[this.#at].ms) {
			const late = this.#elapsed - keys[this.#at].ms;
			const next = this.#next();
			const { rounds = Infinity } = this.#options;
			// Its first key also follows the ones before the loop: no round is over there.
			const roundOver = this.#at + 1 === loop?.[1] && next === loop[0];
			if (next === undefined || (roundOver && this.#round++ >= rounds)) {
				this.#over = true;
				this.#since = undefined;
				this.#elapsed = next === undefined ? 0 : keys[this.#at].ms;
				this.#draw();
				if (this.#finished) this.#finished.resolve();
				else this.#options.onend?.();
				return;
			}
			this.#go(next);
			this.#elapsed = late > LATE_MS ? 0 : late;
		}
		const key = keys[this.#at];
		const tween = this.#tween();
		const start = key.ms - tween;
		let wait = (tween ? start : key.ms) - this.#elapsed;
		if (tween && wait <= 0) {
			if (!key.fps) {
				this.#frame = requestAnimationFrame(this.#run);
				return this.#draw();
			}
			const step = tween / this.#steps(tween, key.fps);
			const done = Math.floor((this.#elapsed - start) / step);
			wait = start + (done + 1) * step - this.#elapsed;
		}
		this.#timer = setTimeout(this.#run, wait * this.#rate);
		this.#draw();
	};

	/** How long the key it is at takes to change into the next; 0 = it does not. */
	#tween(): number {
		const { keys } = this.#loaded.motion;
		const { frame, tween = 0 } = keys[this.#at];
		const next = this.#next();
		return next === undefined || keys[next].frame === frame ? 0 : tween;
	}

	/** How many draws a change of `ms` has at `fps` a second. */
	#steps(ms: number, fps: number) {
		return Math.max(1, Math.floor((ms * fps) / 1000));
	}

	/** How much of the change into the next key has happened. */
	#share(): number {
		const { ms, fps } = this.#loaded.motion.keys[this.#at];
		const tween = this.#tween();
		if (!tween) return 0;
		const share = (this.#elapsed - (ms - tween)) / tween;
		if (share <= 0) return 0;
		if (!fps) return Math.min(share, 1);
		const steps = this.#steps(tween, fps);
		return Math.min(Math.floor(share * steps) / steps, 1);
	}

	#draw() {
		const { motion } = this.#loaded;
		const share = this.#share();
		const { frame } = motion.keys[this.#at];
		const next = motion.keys[this.#next() ?? this.#at].frame;
		const shows = share ? `${frame} ${next} ${share}` : frame;
		if (shows === this.#shows) return;
		this.#shows = shows;
		this.#context?.transferFromImageBitmap(
			painter().draw(
				this.canvas,
				motion,
				layersBetween(this.#loaded, frame, next, share),
			),
		);
	}
}
