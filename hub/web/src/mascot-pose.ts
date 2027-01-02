import { manualLeft, type TicketRow } from "../../../shared/src/index.ts";

/** What the mascot does (FOX-288). */
export type Pose = "blocked" | "asking" | "done" | "working" | "idle";

/** How long she shows that a ticket is done. */
export const DONE_MS = 30_000;

type Seen = Pick<TicketRow, "id" | "status" | "manualSteps">;

/** What each new ticket list means for her: the pose, and whether a ticket just started. */
export class TicketWatch {
	#before?: Map<number, TicketRow["status"]>;
	#blocked = false;
	#running = false;
	/** A ticket waits for the owner: in review, or done with manual steps left (FOX-326). */
	#waiting = false;
	#doneUntil = 0;

	/** Takes a list loaded at `now`; true = a ticket started since the one before (the first only says how things are). */
	update(tickets: readonly Seen[], now: number): boolean {
		const before = this.#before;
		const became = (status: TicketRow["status"]) =>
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

/** What she does: a motion (art/motion.md) of hub/web/assets/fox/motion/. */
export type Act = {
	motion: string;
	/** The way she looks when she sits: her shadow lies under all of her then (FOX-337). */
	sits?: "left" | "right";
};

/** What she does in a pose; the times are the owner's (art/characters/brom-fox/setting.md). */
export const POSES: Record<Exclude<Pose, "working">, Act> = {
	blocked: { motion: "blocked" },
	asking: { motion: "asking" },
	done: { motion: "done" },
	idle: { motion: "idle" },
};

/** Typing on her feet: also how she stands still while a ticket runs. */
export const TYPING: Act = { motion: "working" };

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

/** How long a motion's keys take together. */
export const lasts = (keys: { ms: number }[]) =>
	keys.reduce((sum, { ms }) => sum + ms, 0);

/** How many rounds of `ms` an act has while a ticket runs: as near to a minute as they come. */
export const roundsOf = (ms: number) => Math.round(60_000 / ms);
