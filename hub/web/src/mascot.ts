import type { DeviceConn, Ticket } from "../../../shared/src/index.ts";
import { api } from "./api.ts";
import { el, pageVersion } from "./dom.ts";
import {
	type Cell,
	distance,
	flee,
	type Leg,
	lapCells,
	legCells,
	Mouse,
	NEAR,
	type Room,
	SHEETS,
	type Sheet,
	shadowOf,
	stroll,
	wayOf,
} from "./mascot-moves.ts";
import {
	type Act,
	lasts,
	nextAct,
	POSES,
	type Pose,
	roundsOf,
	TicketWatch,
	TYPING,
} from "./mascot-pose.ts";
import { canMove } from "./motion-gl.ts";
import { loadMotion, MotionPlayer } from "./motion-player.ts";
import { oneAtATime } from "./one-at-a-time.ts";
import { LS } from "./repos.ts";

/** Whether she is shown, kept in this browser: "shown", or anything else for hidden. */
const MASCOT_KEY = "fox.mascot";

/** A cell's width as a share of her pose's, a 256th of it: app.css makes .mascot-run 138% wide. */
const UNIT = 1.38 / 256;

/** How long she stands before a stroll: 1 to 3 minutes. */
const restMs = () => (1 + Math.random() * 2) * 60_000;

/** A file of hub/web/assets/fox/. */
const assetUrl = (file: string) => `/admin/assets/${pageVersion()}/fox/${file}`;
const pictureUrl = (name: string) => assetUrl(`${name}.webp`);

/** One of the pictures in hub/web/assets/fox/, loaded and ready to draw. */
async function picture(name: string): Promise<HTMLImageElement> {
	const img = el("img", { src: pictureUrl(name), alt: "" });
	await img.decode();
	return img;
}

/** One of the motions in hub/web/assets/fox/motion/; its pieces are beside it. */
const motion = (name: string) =>
	loadMotion(assetUrl(`motion/${name}.json`), (piece) =>
		assetUrl(`motion/${piece}`),
	);

/** Fetches all of `act`, so that it is there when she comes to it. */
const fetchAct = (act: Act): Promise<unknown> =>
	"motion" in act
		? motion(act.motion)
		: Promise.all([...new Set(act.cells.map(([name]) => name))].map(picture));

/** Plays `cells` on `on`, each looking as `look` says. */
function playCells(
	on: HTMLElement,
	cells: Cell[],
	look: (cell: Cell) => Keyframe,
): Animation {
	// She moves on only when the cell changes, both in one animation: a foot
	// on the ground then stays on its spot of the page. So the speed is
	// fixed, and a longer way takes longer.
	const total = cells.reduce((sum, { ms }) => sum + ms, 0);
	let start = 0;
	const keyframes = cells.map((cell): Keyframe => {
		const offset = start / total;
		start += cell.ms;
		return { ...look(cell), offset, easing: "step-end" };
	});
	// The stand holds to the end, and until the pose has replaced it.
	return on.animate(
		[...keyframes, { ...look(cells[cells.length - 1]), offset: 1 }],
		{ duration: total, fill: "forwards" },
	);
}

/**
 * <fox-mascot> (FOX-288): Brom Fox, in front of the page in either theme once
 * the header's logo has shown her (FOX-318); hidden until then. She stands in
 * the pose of what goes on, walks to another place now and then, and leaves
 * when the mouse comes near (FOX-313); when a ticket starts she runs one lap
 * from where she stands (FOX-302). There is only ever one of her. Under reduced
 * motion she stays in the corner. On a phone it is empty; while she is hidden
 * too, and then it loads nothing, neither pictures nor tickets.
 */
export class FoxMascot extends HTMLElement {
	#phone = matchMedia("(width <= 760px)");
	#still = matchMedia("(prefers-reduced-motion: reduce)");
	#api = api("/admin/api/tickets");
	/** Undefined while she is hidden: what starts meanwhile is no news later. */
	#watch = LS.get(MASCOT_KEY) === "shown" ? new TicketWatch() : undefined;
	#asking = false;
	/** The pose on screen (or whose pictures are loading). */
	#pose?: Pose;
	/** Plays the motion on screen, if it is one. */
	#player?: MotionPlayer;
	/** What she does the next time she works (FOX-324). */
	#act = nextAct(undefined, Math.random);
	/** The pose's pictures, or .mascot-run while she moves. */
	#her = el("div");
	/** On the ground behind her as long as she is on screen (FOX-337): one for all she does, so that it never jumps or blinks. */
	#shadow = el("div.mascot-shadow");
	/** Moves the shadow along with her. */
	#shadowRun?: Animation;
	/** At her place, as big as a pose. */
	#box = el("div.mascot", {}, this.#shadow, this.#her);
	#mouse = new Mouse();
	/** Until she stands again; the poses wait meanwhile. */
	#moving?: "legs" | "lap";
	/** A ticket started while she walked: the lap comes after it. */
	#lapNext = false;
	#animation?: Animation;
	#restTimer?: ReturnType<typeof setTimeout>;
	/** Every sheet, kept so that she can leave at once. */
	#sheets?: HTMLImageElement[];
	#frameTimer?: ReturnType<typeof setTimeout>;
	#doneTimer?: ReturnType<typeof setTimeout>;

	connectedCallback() {
		this.ariaHidden = "true";
		this.#phone.onchange = () => this.#render();
		this.#still.onchange = () => {
			this.#animation?.cancel();
			this.#shadowRun?.cancel();
			this.#pose = undefined; // drawn anew, moving or not
			this.#render();
		};
		window.addEventListener("mousemove", (e) => {
			this.#mouse.moved({ x: e.clientX, y: e.clientY }, e.timeStamp);
			this.#flee();
		});
		document.documentElement.addEventListener("mouseleave", () =>
			this.#mouse.left(),
		);
		void this.#reload();
		this.#render();
	}

	get shown() {
		return this.#watch !== undefined;
	}

	/** Shows or hides her at once, and keeps it. */
	toggle() {
		const shown = !this.shown;
		LS.set(MASCOT_KEY, shown ? "shown" : "hidden");
		this.#watch = shown ? new TicketWatch() : undefined;
		void this.#reload();
		this.#render();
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

	readonly #reload = oneAtATime(() => this.#load());

	async #load() {
		const watch = this.#watch;
		if (!watch) return;
		const { tickets } = await this.#api<{ tickets: Ticket[] }>("GET");
		if (watch !== this.#watch) return;
		if (watch.update(tickets, performance.now())) this.#lap();
		this.#render();
	}

	/** Whether she may move now. A hidden page would hold it until it is seen again (FOX-296). */
	#mayMove() {
		return (
			this.#watch &&
			!this.#phone.matches &&
			!this.#still.matches &&
			!document.hidden
		);
	}

	#room(): Room {
		// She has no box yet when a ticket starts before her first picture is there.
		if (!this.#box.isConnected) this.append(this.#box);
		const { x, y, width, height } = this.#box.getBoundingClientRect();
		return {
			page: { width: this.clientWidth, height: this.clientHeight },
			box: { x, y, width, height },
			unit: width * UNIT,
		};
	}

	/** One lap from her place and back to it; one that starts during a lap is no reason for another. */
	#lap() {
		if (!this.#mayMove()) return;
		if (this.#moving) {
			this.#lapNext = this.#moving === "legs";
			return;
		}
		void this.#move(lapCells(this.#room()));
	}

	/** Away from a mouse that is near: running when it came suddenly and there is room to, else walking. */
	#flee() {
		const { at } = this.#mouse;
		if (!at || this.#moving || !this.#box.isConnected || !this.#mayMove())
			return;
		const room = this.#room();
		if (distance(room.box, at) > NEAR) return;
		const legs = flee(
			room,
			at,
			this.#mouse.sudden(performance.now()) ? ["run", "walk"] : ["walk"],
			Math.random,
		);
		if (legs) this.#go(room, legs);
	}

	/** Stands from now on, until she strolls somewhere else. */
	#rest() {
		clearTimeout(this.#restTimer);
		if (this.#mayMove())
			this.#sheets ??= Object.keys(SHEETS).map((name) =>
				el("img", { src: pictureUrl(name), fetchpriority: "low" }),
			);
		this.#restTimer = setTimeout(() => {
			if (!this.#mayMove()) return this.#rest();
			if (this.#moving) return; // rests again after it
			const room = this.#room();
			const legs = stroll(room, Math.random);
			if (legs) this.#go(room, legs);
			else this.#rest();
		}, restMs());
	}

	#go({ page, box, unit }: Room, legs: Leg[]) {
		const way = wayOf(legs, unit);
		void this.#move(legCells(legs, unit), {
			"--right": `${page.width - box.width - box.x - way.x}px`,
			"--bottom": `${page.height - box.height - box.y - way.y}px`,
		});
	}

	/** Plays `cells`, which are placed from where she ends up: `place`, or for a lap where she stands. */
	async #move(cells: Cell[], place?: Record<string, string>) {
		this.#moving = place ? "legs" : "lap";
		try {
			const sheets = [...new Set(cells.map(({ sheet }) => sheet))];
			await Promise.all(sheets.map(picture)); // shown at once
			this.#pose = undefined; // drawn anew after this, and one still loading must not replace her
			await this.#standUp();
			if (!this.#mayMove()) return;
			const run = el("div.mascot-run");
			run.style.backgroundImage = sheets
				.map((s) => `url("${pictureUrl(s)}")`)
				.join();
			run.style.backgroundSize = sheets
				.map((s) => `${SHEETS[s] * 100}% 100%`)
				.join();
			for (const [name, px] of Object.entries(place ?? {}))
				this.#box.style.setProperty(name, px);
			this.#put(run);
			this.#animation = this.#animate(run, cells, sheets);
			// Fetched while she moves, or she would wait for them at her place.
			const next = this.#poseNow();
			if (next) void fetchAct(this.#actOf(next));
			await this.#animation.finished.catch(() => {}); // cancelled: it ends early
		} finally {
			const moved = this.#animation !== undefined;
			const lap = this.#lapNext;
			this.#moving = undefined;
			this.#animation = undefined;
			this.#lapNext = false;
			this.#rest();
			if (lap) this.#lap();
			// The mouse may be where she stopped. Not when her pictures failed to
			// load: that would ask for them again without end.
			else if (moved) this.#flee();
			this.#render();
		}
	}

	/** Moves her, and her shadow along with her. */
	#animate(run: HTMLElement, cells: Cell[], sheets: Sheet[]): Animation {
		this.#shadowRun = playCells(this.#shadow, cells, (cell) => {
			const { x, air } = shadowOf(cell);
			return {
				// x is from the middle of her box, the shadow's own place is at --at.
				translate: `calc(var(--width) * (${x * UNIT} + (280 - var(--at)) / 560)) calc(var(--width) * ${cell.y * UNIT})`,
				scale: air ? "0.75" : "1",
				opacity: `calc(var(--shade) * ${air ? 0.5 : 1})`,
			};
		});
		return playCells(run, cells, ({ sheet, cell, x, y }) => ({
			translate: `${(x / 256) * 100}% ${(y / 256) * 100}%`,
			// The sheets not shown are moved out of the box.
			backgroundPositionX: sheets
				.map((s) =>
					s === sheet ? `${(cell / (SHEETS[s] - 1)) * 100}%` : "200%",
				)
				.join(),
		}));
	}

	/** The shadow of her standing, or sitting that way; it takes `ms` to become it. */
	#cast(sits: "left" | "right" | undefined, ms: number) {
		this.#shadow.style.transitionDuration = `${ms}ms`;
		this.#shadow.dataset.sits = sits ?? "";
	}

	/** The only one on screen from now on; the pose before it plays no further. */
	#put(...now: HTMLElement[]) {
		clearTimeout(this.#frameTimer);
		this.#player?.stop();
		this.#player = undefined;
		this.#shadowRun?.cancel();
		const came = now.length > 0 && !this.#her.childElementCount;
		this.#her.replaceChildren(...now);
		if (!now.length) this.#box.remove();
		else if (!this.#box.isConnected) this.append(this.#box);
		if (!came) return;
		// She comes standing. Laid out now, or sitting down at once would not
		// be a transition.
		this.#cast(undefined, 0);
		this.#shadow.getBoundingClientRect();
		this.#rest();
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
			this.#animation?.cancel();
			this.#pose = undefined;
			this.#put();
			return;
		}
		if (this.#moving) return; // drawn when she stands
		if (pose === "done")
			this.#doneTimer = setTimeout(() => this.#render(), 1000);
		if (pose === this.#pose) return;
		this.#pose = pose;
		void this.#show(pose);
	}

	/** Whether she stands still in `pose`: always under reduced motion, and at work without WebGL, where a motion never ends. */
	#rests(pose: Pose) {
		return this.#still.matches || (pose === "working" && !canMove());
	}

	#actOf(pose: Pose): Act {
		if (pose !== "working") return POSES[pose];
		return this.#rests(pose) ? TYPING : this.#act;
	}

	/** When she sits: up on her feet, from the picture on screen on (FOX-324). */
	async #standUp() {
		if (!this.#player || this.#still.matches) return;
		const { ms, over } = this.#player.finish();
		if (!ms) return;
		this.#cast(undefined, ms);
		await over;
	}

	/** Swaps to `pose` once all its pictures are there and she stands, then plays them. */
	async #show(pose: Pose) {
		const act = this.#actOf(pose);
		const rests = this.#rests(pose);
		// While she works she does one thing after the other, about a minute each.
		const working = pose === "working" && !rests;
		const next = working ? () => void this.#show(pose) : undefined;
		const play =
			"motion" in act
				? await this.#motion(act, rests, next)
				: await this.#cells(act, rests, next);
		if (pose !== this.#pose) return;
		await this.#standUp();
		if (pose !== this.#pose) return;
		play();
		if (!working) return;
		this.#act = nextAct(act, Math.random);
		// Fetched meanwhile, or she would wait for it at the end of this one.
		void fetchAct(this.#act);
	}

	/** Loads a motion; what it returns puts it on screen. With `next` it plays about a minute, then calls it. */
	async #motion(
		{ motion: name, sits }: Extract<Act, { motion: string }>,
		still: boolean,
		next?: () => void,
	) {
		const loaded = await motion(name);
		const { keys, loop = [0, keys.length] } = loaded.motion;
		return () => {
			const player = new MotionPlayer(loaded, {
				still,
				rounds: next && roundsOf(lasts(keys.slice(...loop))),
				onend: next,
			});
			this.#put(player.canvas);
			this.#player = player;
			this.#cast(sits, lasts(keys.slice(0, loop[0])));
			player.start();
		};
	}

	/** The same for cell pictures. */
	async #cells(
		{ cells }: Extract<Act, { cells: unknown }>,
		still: boolean,
		next?: () => void,
	) {
		const frames = still ? cells.slice(0, 1) : cells;
		const names = [...new Set(frames.map(([name]) => name))];
		const imgs = await Promise.all(names.map(picture));
		const show = (name: string) => {
			for (const [i, img] of imgs.entries())
				img.classList.toggle("on", names[i] === name);
		};
		return () => {
			show(names[0]);
			this.#put(...imgs);
			this.#cast(undefined, 0);
			if (still) return;
			let left = next ? roundsOf(lasts(frames)) : Infinity;
			const play = (i: number) => {
				if (i === frames.length) {
					if (--left === 0) return next?.();
					i = 0;
				}
				const [name, ms] = frames[i];
				show(name);
				this.#frameTimer = setTimeout(play, ms, i + 1);
			};
			play(0);
		};
	}
}

customElements.define("fox-mascot", FoxMascot);

declare global {
	interface HTMLElementTagNameMap {
		"fox-mascot": FoxMascot;
	}
}
