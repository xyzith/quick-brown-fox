import type { DeviceConn, Ticket } from "../../../shared/src/index.ts";
import { api } from "./api.ts";
import { el, pageVersion } from "./dom.ts";
import { type Pose, ROUNDS, TicketWatch } from "./mascot-pose.ts";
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

/**
 * <fox-mascot> (FOX-288): Brom Fox in the Fox theme. Beside the page she
 * stands in the pose of what goes on (not on a phone), and she runs across
 * once when a ticket starts (not under reduced motion). In the Plain theme it
 * is empty and loads nothing, neither pictures nor tickets.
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
	#frameTimer?: ReturnType<typeof setTimeout>;
	#doneTimer?: ReturnType<typeof setTimeout>;

	connectedCallback() {
		this.ariaHidden = "true";
		window.addEventListener("fox-theme", () => this.#themeChanged());
		this.#phone.onchange = () => this.#render();
		this.#still.onchange = () => {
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
		if (!this.#watch) this.replaceChildren();
		void this.#reload();
		this.#render();
	}

	readonly #reload = oneAtATime(() => this.#load());

	async #load() {
		const watch = this.#watch;
		if (!watch) return;
		const { tickets } = await this.#api<{ tickets: Ticket[] }>("GET");
		if (watch !== this.#watch) return;
		if (watch.update(tickets, performance.now()) && !this.#still.matches)
			void this.#run();
		this.#render();
	}

	/** Across the page once, on top of a run still going. */
	async #run() {
		await picture("run"); // the animation starts with its picture there
		// A hidden page ends no animation: the run would stay (FOX-296).
		if (!foxTheme() || document.hidden) return;
		const run = el("div.mascot-run");
		this.append(run);
		// She moves on only when the frame changes, both in one animation: a foot
		// on the ground then stays on its spot of the page. So the speed is
		// fixed, and a wider page takes longer.
		const width = run.offsetWidth;
		const stride = width * RUN.stride;
		const steps = Math.ceil((this.clientWidth + width) / stride);
		const keyframes = Array.from({ length: steps + 1 }, (_, i) => ({
			translate: `${i * stride - width}px`,
			backgroundPositionX: `${-(i % RUN.frames) * width}px`,
			easing: "step-end",
		}));
		run.animate(keyframes, steps * RUN.frameMs).onfinish = () => run.remove();
	}

	#render() {
		clearTimeout(this.#doneTimer);
		const pose =
			this.#phone.matches || !this.#watch
				? undefined
				: this.#watch.pose(this.#asking, performance.now());
		if (pose === "done")
			this.#doneTimer = setTimeout(() => this.#render(), 1000);
		if (pose === this.#pose) return;
		this.#pose = pose;
		void this.#show(pose);
	}

	/** Swaps to `pose` once all its pictures are there, then plays them. */
	async #show(pose: Pose | undefined) {
		if (!pose) {
			clearTimeout(this.#frameTimer);
			this.querySelector(".mascot")?.remove();
			return;
		}
		const round = this.#still.matches ? ROUNDS[pose].slice(0, 1) : ROUNDS[pose];
		const names = [...new Set(round.map(([name]) => name))];
		const imgs = await Promise.all(names.map(picture));
		if (pose !== this.#pose) return;
		clearTimeout(this.#frameTimer);
		const show = (name: string) => {
			for (const [i, img] of imgs.entries())
				img.classList.toggle("on", names[i] === name);
		};
		show(names[0]);
		this.querySelector(".mascot")?.remove();
		this.prepend(el("div.mascot", {}, ...imgs));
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
