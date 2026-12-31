import { manualLeft, type Ticket } from "../../../shared/src/index.ts";

/** What the mascot does (FOX-288); each has its own pictures in hub/web/assets/fox/. */
export type Pose = "blocked" | "asking" | "done" | "working" | "idle";
/** A picture (file name without .webp) and how long it stays; `Infinity` ends the round there. */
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

/**
 * One deep breath (FOX-310), from the done picture and back to it: how long each
 * cell shows. The numbers are `ms` in art/characters/brom-fox/breath/keys.js.
 */
const BREATH_MS = [180, 220, 220, 220, 240, 260, 540, 80, 80, 180, 300, 300];

/** `n` times the same frames, one after the other. */
const times = (n: number, frames: Frame[]): Frame[] =>
	Array.from({ length: n }, () => frames).flat();
/** The tail's sway: the cells `<name>-tail-1` to `-<n>` and back. */
const sway = (name: string, n: number): Frame[] =>
	Array.from({ length: 2 * n - 1 }, (_, i) => [
		`${name}-tail-${n - Math.abs(n - 1 - i)}`,
		190,
	]);

/**
 * One round of a pose's pictures, played over and over unless a frame stays for
 * good; the times are the owner's (art/characters/brom-fox/setting.md). The first
 * is the one the pose rests on: all there is under reduced motion.
 */
export const ROUNDS: Record<Pose, Frame[]> = {
	// The stare, a breath in, then the sigh: a pose of its own (FOX-324).
	blocked: [
		["blocked", 8000],
		["blocked-sigh-1", 160],
		["blocked-sigh-2", 180],
		["blocked-sigh-3", 420],
		["blocked-sigh-4", 80],
		["blocked-hips-1", 90],
		["blocked-hips-2", 110],
		["blocked-hips-3", 160],
		["blocked-hips-4", 220],
		["blocked-hips-5", 1700],
		["blocked-hips-4", 160],
		["blocked-hips-2", 110],
		["blocked-sigh-5", 90],
		["blocked", 300],
	],
	asking: [
		...times(3, [
			["asking", 100],
			["asking-wave-1", 100],
			["asking-wave-2", 200],
			["asking-wave-1", 100],
		]),
		["asking", 3000],
	],
	done: [
		...BREATH_MS.map(
			(ms, i): Frame => [i === 0 ? "done" : `done-breath-${i}`, ms],
		),
		["done", Infinity],
	],
	working: [
		...times(20, [
			["working", 120],
			["working-type-1", 120],
			["working-type-2", 120],
			["working-type-3", 120],
		]),
		["working-look", 1500],
	],
	idle: [
		["idle-rest", 9000],
		["idle-mid", 220],
		["idle", 1500],
		["idle-mid", 220],
	],
};

/** One thing she does while a ticket runs (FOX-324). */
export interface Act {
	/** Played over and over for about ACT_MS. */
	round: Frame[];
	/** Played once before it: she sits down. */
	down?: Frame[];
	/** Played once after it, and before anything else she is to do: she stands up. */
	up?: Frame[];
	/** The way she looks when she sits: her shadow lies under all of her then (FOX-337). */
	sits?: "left" | "right";
}

/** About how long an act goes on: it ends with a round. */
const ACT_MS = 60_000;

const THINK_TYPING: Frame[] = [
	["working-think-type-1", 120],
	["working-think-type-3", 110],
	["working-think-type-2", 90],
	["working-think-type-1", 130],
	["working-think-type-2", 90],
	["working-think-type-3", 110],
];

/** Reads for `ms`, turns the sheet over and lets it float away. */
const leaf = (ms: number): Frame[] => [
	["working-papers", ms],
	...[130, 170, 130, 130, 140, 140, 150, 160].map(
		(ms, i): Frame => [`working-papers-${i + 1}`, ms],
	),
];

/** Sits on the floor and types: `typing` over and over, and a sway of the tail. */
const sit = (name: string, sits: Act["sits"], typing: Frame[]): Act => ({
	sits,
	down: [
		[`${name}-down-1`, 200],
		[`${name}-down-2`, 200],
	],
	round: [
		...times(5, typing),
		[name, 500],
		...sway(name, 3),
		[name, 500],
		...times(3, typing),
		[name, 300],
	],
	up: [
		[`${name}-down-2`, 150],
		[`${name}-down-1`, 150],
	],
});

/** What she does while a ticket runs, one after the other in any order. */
export const ACTS: Act[] = [
	{ round: ROUNDS.working },
	{
		round: [
			["working-think", 900],
			...sway("working-think", 4),
			["working-think", 500],
			...sway("working-think", 4),
			["working-think", 600],
			["working-think-half", 140],
			...times(6, THINK_TYPING),
			["working-think-half", 140],
		],
	},
	{ round: [2200, 1500, 2700].flatMap(leaf) },
	sit("working-sitl", "left", [
		["working-sitl", 120],
		["working-sitl-type-2", 110],
		["working-sitl-type-1", 90],
		["working-sitl", 130],
		["working-sitl-type-1", 90],
		["working-sitl-type-2", 110],
	]),
	sit("working-sitr", "right", [
		["working-sitr", 90],
		["working-sitr-type-1", 120],
		["working-sitr", 80],
		["working-sitr-type-2", 120],
	]),
];

/** Any act but `last`, each as likely as the others. */
export function nextAct(last: Act | undefined, random: () => number): Act {
	const others = ACTS.filter((act) => act !== last);
	return others[Math.floor(random() * others.length)];
}

/** How long `frames` take together. */
export const lasts = (frames: Frame[]) =>
	frames.reduce((sum, [, ms]) => sum + ms, 0);

/** An act from its start until she may stand up: whole rounds, as near to ACT_MS as they come. */
export function actFrames({ down = [], round }: Act): Frame[] {
	return [...down, ...times(Math.round(ACT_MS / lasts(round)), round)];
}
