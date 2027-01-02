import { MAX_STOP_REASON } from "@fox/shared";
import type { Runner } from "../runner.ts";

const LOOK_MS = 1_000;
const EXITED =
	"Claude exited in the middle of a turn, after the runner had restarted under it";

/**
 * The claudes left alive from before a runner restart (FOX-418): nobody reads
 * their output, so their end is looked for.
 */
export class Leftovers {
	readonly #r: Runner;
	/** Session → whether its claude was in a turn at the start. */
	#left = new Map<string, boolean>();
	#timer?: ReturnType<typeof setInterval>;

	constructor(r: Runner) {
		this.#r = r;
	}

	async open() {
		this.#left = await this.#r.sessions.leftovers();
		if (!this.#left.size) return;
		this.#r.log(
			`claude still running from before the restart: ${[...this.#left.keys()].join(", ")}`,
		);
		this.#timer = setInterval(() => void this.#look(), LOOK_MS);
		this.#timer.unref();
	}

	get size(): number {
		return this.#left.size;
	}

	stop() {
		clearInterval(this.#timer);
	}

	async #look() {
		for (const [id, inTurn] of [...this.#left]) {
			try {
				if (await this.#r.sessions.isLeftover(id)) continue;
				// Two looks may overlap: only one takes it.
				if (!this.#left.delete(id)) continue;
				this.#r.workingChanged();
				if (inTurn) await this.#goOn(id);
				void this.#r.tellSession(id);
			} catch (e) {
				this.#r.log(
					`session ${id}: claude from before the restart: ${(e as Error).message}`,
				);
			}
		}
		if (!this.#left.size) this.stop();
	}

	/** A ticket session whose turn did not end well goes the way of a restart's cut-off ones. */
	async #goOn(id: string) {
		const { sessions, quotaWatch, testJobs } = this.#r;
		if (await sessions.hasClaude(id)) return;
		if (!(await sessions.authorizedTicketSession(id))) return;
		// Its test job's end wakes it.
		if (testJobs.testWaits.ids.includes(id)) return;
		const turn = await sessions.lastTurn(id);
		if (!turn?.open && !turn?.error) return;
		const left = (turn.error ?? EXITED).slice(0, MAX_STOP_REASON);
		if (turn.error && !(await sessions.markStopped(id, left, true))) return;
		this.#r.log(`session ${id}: ${left}`);
		quotaWatch.cutOff.set(id, {
			...quotaWatch.cutOff.get(id),
			agent: await sessions.agentIn(id),
			left,
		});
		quotaWatch.look();
	}
}
