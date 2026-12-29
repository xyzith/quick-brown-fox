import type { DeviceConn, Ticket } from "../../../shared/src/index.ts";
import { api } from "./api.ts";
import { el, pageVersion } from "./dom.ts";
import { type Frame, type Pose, ROUNDS, TicketWatch } from "./mascot-pose.ts";
import { oneAtATime } from "./one-at-a-time.ts";
import { foxTheme } from "./theme.ts";

/**
 * The run (FOX-294): run.webp's frames, how long each shows, and how far she
 * gets in one, as a share of her width. The numbers belong to the picture:
 * `RUN.step` in art/characters/brom-fox/run/gait.js, out of 1024.
 */
const RUN = { frames: 12, frameMs: 50, stride: 112 / 1024 };

/** One of the pictures in hub/web/assets/fox/, loaded and ready to draw. */
async function picture(name: string): Promise<HTMLImageElement> {
	const img = el("img", {
		src: `/admin/assets/${pageVersion()}/fox/${name}.webp`,
		alt: "",
	});
	await img.decode();
	return img;
}

const pictureNames = (round: Frame[]) => [
	...new Set(round.map(([name]) => name)),
];

/**
 * <fox-mascot> (FOX-288): Brom Fox in the Fox theme. Beside the page she
 * stands in the pose of what goes on, and when a ticket starts she runs one
 * lap from there (FOX-302; not under reduced motion): there is only ever one
 * of her. On a phone it is empty; in the Plain theme too, and then it loads
 * nothing, neither pictures nor tickets.
 */
class FoxMascot extends HTMLElement {
	#phone = matchMedia("(width <= 760px)");
	#still = matchMedia("(prefers-reduced-motion: reduce)");
	#api = api("/admin/api/tickets");
	/** Undefined in the Plain theme: what starts meanwhile is no news later. */
	#watch?: TicketWatch;
	#asking = false;
	/** The pose on screen (or whose pictures are loading). */
	#pose?: Pose;
	/** From a ticket's start until she is back; the poses wait meanwhile. */
	#running = false;
	#lap?: Animation;
	#frameTimer?: ReturnType<typeof setTimeout>;
	#doneTimer?: ReturnType<typeof setTimeout>;

	connectedCallback() {
		this.ariaHidden = "true";
		window.addEventListener("fox-theme", () => this.#themeChanged());
		this.#phone.onchange = () => this.#render();
		this.#still.onchange = () => {
			this.#lap?.cancel();
			this.#pose = undefined; // drawn anew, moving or not
			this.#render();
		};
		this.#themeChanged();
	}

	/** Follow the hub's ticket hints, and the chats that wait for an answer. */
	watch(conn: DeviceConn, chat: HTMLElement) {
		conn.onTicket(() => void this.#reload());
		let online = conn.anyOnline;
		conn.onStatus(() => {
			// Hints were missed while the page was cut off.
			if (conn.anyOnline && !online) void this.#reload();
			online = conn.anyOnline;
		});
		chat.addEventListener("fox-waiting", (e) => {
			this.#asking = e.detail;
			this.#render();
		});
	}

	#themeChanged() {
		this.#watch = foxTheme() ? new TicketWatch() : undefined;
		void this.#reload();
		this.#render();
	}

	readonly #reload = oneAtATime(() => this.#load());

	async #load() {
		const watch = this.#watch;
		if (!watch) return;
		const { tickets } = await this.#api<{ tickets: Ticket[] }>("GET");
		if (watch !== this.#watch) return;
		if (watch.update(tickets, performance.now())) void this.#run();
		this.#render();
	}

	/** Whether she may run now. A hidden page would hold the lap until it is seen again (FOX-296). */
	#mayRun() {
		return (
			this.#watch &&
			!this.#phone.matches &&
			!this.#still.matches &&
			!document.hidden
		);
	}

	/** One lap: out over the right edge, in over the left, back to her place. */
	async #run() {
		if (this.#running || !this.#mayRun()) return;
		this.#running = true;
		try {
			await picture("run"); // she turns into it at once
			if (!this.#mayRun()) return;
			const run = el("div.mascot-run");
			this.#pose = undefined; // one still loading must not replace the run
			this.#put(run);
			this.#lap = this.#animate(run);
			// Fetched while she runs, or she would wait for them at her place.
			const next = this.#poseNow();
			if (next) void Promise.all(pictureNames(ROUNDS[next]).map(picture));
			await this.#lap.finished.catch(() => {}); // cancelled: the lap ends early
		} finally {
			this.#running = false;
			this.#lap = undefined;
			this.#render();
		}
	}

	#animate(run: HTMLElement): Animation {
		// She moves on only when the frame changes, both in one animation: a foot
		// on the ground then stays on its spot of the page. So the speed is
		// fixed, and a wider page takes longer.
		const width = run.offsetWidth;
		const stride = width * RUN.stride;
		const out = Math.ceil((this.clientWidth - run.offsetLeft) / stride);
		const back = Math.ceil((run.offsetLeft + width) / stride);
		const steps = out + back;
		// Strides from her place: 0 up to out, then -back up to 0.
		const keyframes = Array.from({ length: steps + 1 }, (_, i) => ({
			translate: `${(i < out ? i : i - steps) * RUN.stride * 100}%`,
			backgroundPositionX: `${((i % RUN.frames) / (RUN.frames - 1)) * 100}%`,
			easing: "step-end",
		}));
		return run.animate(keyframes, steps * RUN.frameMs);
	}

	/** The only one on screen from now on; the pose before it plays no further. */
	#put(...now: HTMLElement[]) {
		clearTimeout(this.#frameTimer);
		this.replaceChildren(...now);
	}

	/** Undefined: there is to be none of her. */
	#poseNow(): Pose | undefined {
		if (this.#phone.matches) return;
		return this.#watch?.pose(this.#asking, performance.now());
	}

	#render() {
		clearTimeout(this.#doneTimer);
		const pose = this.#poseNow();
		if (!pose) {
			this.#lap?.cancel();
			this.#pose = undefined;
			this.#put();
			return;
		}
		if (this.#running) return; // drawn when she is back
		if (pose === "done")
			this.#doneTimer = setTimeout(() => this.#render(), 1000);
		if (pose === this.#pose) return;
		this.#pose = pose;
		void this.#show(pose);
	}

	/** Swaps to `pose` once all its pictures are there, then plays them. */
	async #show(pose: Pose) {
		const round = this.#still.matches ? ROUNDS[pose].slice(0, 1) : ROUNDS[pose];
		const names = pictureNames(round);
		const imgs = await Promise.all(names.map(picture));
		if (pose !== this.#pose) return;
		const show = (name: string) => {
			for (const [i, img] of imgs.entries())
				img.classList.toggle("on", names[i] === name);
		};
		show(names[0]);
		this.#put(el("div.mascot", {}, ...imgs));
		if (round.length < 2) return;
		const play = (i: number) => {
			const [name, ms] = round[i];
			show(name);
			this.#frameTimer = setTimeout(play, ms, (i + 1) % round.length);
		};
		play(0);
	}
}

customElements.define("fox-mascot", FoxMascot);

declare global {
	interface HTMLElementTagNameMap {
		"fox-mascot": FoxMascot;
	}
	interface WindowEventMap {
		"fox-theme": Event;
	}
}
