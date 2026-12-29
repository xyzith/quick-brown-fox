import type { Ticket } from "../../../shared/src/index.ts";

/** What the mascot does (FOX-288); each has its own pictures in hub/web/assets/fox/. */
export type Pose = "asking" | "done" | "working" | "idle";
/** A picture (file name without .webp) and how long it stays. */
export type Frame = [picture: string, ms: number];

/** How long she shows that a ticket is done. */
export const DONE_MS = 30_000;

type Seen = Pick<Ticket, "id" | "status">;

/** What each new ticket list means for her: the pose, and whether a ticket just started. */
export class TicketWatch {
	#before?: Map<number, Ticket["status"]>;
	#blocked = false;
	#running = false;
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
		const started = became("running");
		this.#before = new Map(tickets.map((t) => [t.id, t.status]));
		return started;
	}

	/** The first that holds: the owner's answer is needed (`asking`: a chat waits), done just now, a ticket runs, nothing. */
	pose(asking: boolean, now: number): Pose {
		if (asking || this.#blocked) return "asking";
		if (now < this.#doneUntil) return "done";
		return this.#running ? "working" : "idle";
	}
}

/**
 * One round of a pose's pictures, played over and over; the times are the
 * owner's (art/characters/brom-fox/setting.md). The first is the one the pose
 * rests on: all there is under reduced motion.
 */
export const ROUNDS: Record<Pose, Frame[]> = {
	asking: [
		...Array.from({ length: 3 }, (): Frame[] => [
			["asking", 100],
			["asking-wave-1", 100],
			["asking-wave-2", 200],
			["asking-wave-1", 100],
		]).flat(),
		["asking", 3000],
	],
	done: [["done", 0]], // a single picture: nothing to play
	working: [
		...Array.from({ length: 20 }, (): Frame[] => [
			["working", 120],
			["working-type-1", 120],
			["working-type-2", 120],
			["working-type-3", 120],
		]).flat(),
		["working-look", 1500],
	],
	idle: [
		["idle-rest", 9000],
		["idle-mid", 220],
		["idle", 1500],
		["idle-mid", 220],
	],
};
