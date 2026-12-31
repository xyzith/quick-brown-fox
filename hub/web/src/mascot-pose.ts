import { manualLeft, type Ticket } from "../../../shared/src/index.ts";

/** What the mascot does (FOX-288); each has its own pictures in hub/web/assets/fox/. */
export type Pose = "blocked" | "asking" | "done" | "working" | "idle";
/** A picture (file name without .webp) and how long it stays. */
export type Frame = [picture: string, ms: number];

/** How long she shows that a ticket is done. */
export const DONE_MS = 30_000;

type Seen = Pick<Ticket, "id" | "status" | "manualSteps">;

/** What each new ticket list means for her: the pose, and whether a ticket just started. */
export class TicketWatch {
	#before?: Map<number, Ticket["status"]>;
	#blocked = false;
	#running = false;
	/** A ticket waits for the owner: in review, or done with manual steps left (FOX-326). */
	#waiting = false;
	#doneUntil = 0;

	/** Takes a list loaded at `now`; true = a ticket started since the one before (the first only says how things are). */
	update(tickets: readonly Seen[], now: number): boolean {
		const before = this.#before;
		const became = (status: Ticket["status"]) =>
			before !== undefined &&
			tickets.some((t) => t.status === status && before.get(t.id) !== status);
		if (became("done")) this.#doneUntil = now + DONE_MS;
		this.#blocked = tickets.some((t) => t.status === "blocked");
		this.#running = tickets.some((t) => t.status === "running");
		this.#waiting = tickets.some((t) => t.status === "review" || manualLeft(t));
		const started = became("running");
		this.#before = new Map(tickets.map((t) => [t.id, t.status]));
		return started;
	}

	/** The first that holds: a ticket is blocked, a chat waits (`asking`), done just now, a ticket runs, a ticket waits for the owner, nothing. */
	pose(asking: boolean, now: number): Pose {
		if (this.#blocked) return "blocked";
		if (asking) return "asking";
		if (now < this.#doneUntil) return "done";
		if (this.#running) return "working";
		return this.#waiting ? "asking" : "idle";
	}
}

/** `n` times the same frames, one after the other. */
const times = (n: number, frames: Frame[]): Frame[] =>
	Array.from({ length: n }, () => frames).flat();

/** What she does: cell pictures, or a motion (art/motion.md) of hub/web/assets/fox/motion/. */
export type Act =
	/** One round, played over and over. The pose rests on the first: all there is under reduced motion. */
	| { cells: Frame[] }
	/** The way she looks when she `sits`: her shadow lies under all of her then (FOX-337). */
	| { motion: string; sits?: "left" | "right" };

/** What she does in a pose; the times are the owner's (art/characters/brom-fox/setting.md). */
export const POSES: Record<Exclude<Pose, "working">, Act> = {
	blocked: { motion: "blocked" },
	asking: {
		cells: [
			...times(3, [
				["asking", 100],
				["asking-wave-1", 100],
				["asking-wave-2", 200],
				["asking-wave-1", 100],
			]),
			["asking", 3000],
		],
	},
	done: { motion: "done" },
	idle: {
		cells: [
			["idle-rest", 9000],
			["idle-mid", 220],
			["idle", 1500],
			["idle-mid", 220],
		],
	},
};

/** Typing on her feet: also how she stands still while a ticket runs. */
export const TYPING: Act = {
	cells: [
		...times(20, [
			["working", 120],
			["working-type-1", 120],
			["working-type-2", 120],
			["working-type-3", 120],
		]),
		["working-look", 1500],
	],
};

/** What she does while a ticket runs, one after the other in any order (FOX-324). */
export const ACTS: Act[] = [
	TYPING,
	{ motion: "working-think" },
	{ motion: "working-papers" },
	{ motion: "working-sitl", sits: "left" },
	{ motion: "working-sitr", sits: "right" },
];

/** Any act but `last`, each as likely as the others. */
export function nextAct(last: Act | undefined, random: () => number): Act {
	const others = ACTS.filter((act) => act !== last);
	return others[Math.floor(random() * others.length)];
}

/** How long cells or a motion's keys take together. */
export const lasts = (all: (Frame | { ms: number })[]) =>
	all.reduce((sum, one) => sum + ("ms" in one ? one.ms : one[1]), 0);

/** How many rounds of `ms` an act has while a ticket runs: as near to a minute as they come. */
export const roundsOf = (ms: number) => Math.round(60_000 / ms);
