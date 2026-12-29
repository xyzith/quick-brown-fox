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

/**
 * The brake (FOX-308): brake.webp's cells, each with how long it shows and how
 * far left of her place she is, as a share of her width; the last one is the
 * stand. The run's last frame comes `from` before the first cell. The numbers
 * are `at`, `ms` and `from` in art/characters/brom-fox/brake/keys.js.
 */
const BRAKE = {
	from: 190 / 1024,
	cells: [
		{ at: -340 / 1024, ms: 60 },
		{ at: -176 / 1024, ms: 70 },
		{ at: -66 / 1024, ms: 80 },
		{ at: -14 / 1024, ms: 100 },
		{ at: 0, ms: 120 },
		{ at: 0, ms: 500 },
	],
};

/**
 * Which cell of which picture .mascot-run shows. It has both as backgrounds,
 * so neither flashes when they change; the other one is moved out of it.
 */
const cell = (name: "run" | "brake", i: number) => {
	const count = name === "run" ? RUN.frames : BRAKE.cells.length;
	const x = `${(i / (count - 1)) * 100}%`;
	return name === "run" ? `${x}, 200%` : `200%, ${x}`;
};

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
 * lap from there (FOX-302; not under reduced motion) and brakes at her place
 * (FOX-308): there is only ever one of her. On a phone it is empty; in the
 * Plain theme too, and then it loads nothing, neither pictures nor tickets.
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

	/** One lap: out over the right edge, in over the left, brake at her place, stand. */
	async #run() {
		if (this.#running || !this.#mayRun()) return;
		this.#running = true;
		try {
			await Promise.all([picture("run"), picture("brake")]); // shown at once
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
		const last = BRAKE.cells[0].at - BRAKE.from; // where the run ends
		const out = Math.ceil((this.clientWidth - run.offsetLeft) / stride);
		const back = Math.ceil(
			(run.offsetLeft + width + last * width) / stride + 1,
		);
		// Whole rounds, so that the brake always follows the run's last frame; the
		// strides too many are made off the page.
		const strides = Math.ceil((out + back) / RUN.frames) * RUN.frames;
		const shown = [
			...Array.from({ length: strides }, (_, i) => ({
				at:
					i < strides - back
						? i * RUN.stride
						: last - (strides - 1 - i) * RUN.stride,
				ms: RUN.frameMs,
				x: cell("run", i % RUN.frames),
			})),
			...BRAKE.cells.map((c, i) => ({ ...c, x: cell("brake", i) })),
		];
		const total = shown.reduce((sum, { ms }) => sum + ms, 0);
		let start = 0;
		const keyframes = shown.map(({ at, ms, x }) => {
			const offset = start / total;
			start += ms;
			return {
				offset,
				translate: `${at * 100}%`,
				backgroundPositionX: x,
				easing: "step-end",
			};
		});
		// The stand holds to the end, and until the pose has replaced it.
		const { translate, backgroundPositionX } = keyframes[keyframes.length - 1];
		return run.animate(
			[...keyframes, { offset: 1, translate, backgroundPositionX }],
			{ duration: total, fill: "forwards" },
		);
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
			if (ms === Infinity) return; // the round ends on it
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
