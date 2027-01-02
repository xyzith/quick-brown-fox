import type { Runner } from "../runner.ts";

/**
 * Asking the ticket sessions mid-turn to stop at their step, for the machine's
 * shutdown (FOX-262) or the runner's own update (FOX-416), and going on with
 * them afterwards (QuotaWatch.#resumeCutOff). Who was asked, and who is still
 * to be told to go on, is in settings.json: a restart in between loses nobody.
 */
export abstract class Stops {
	protected readonly r: Runner;
	protected abstract readonly reason: string;
	/** What a session asked to stop is told. */
	protected abstract readonly text: string;
	/** What it is told once that is over. */
	abstract readonly goOnText: string;
	/** What it was stopped for, in the log. */
	abstract readonly stoppedFor: string;
	/** What is over then, in the ticket's note. */
	abstract readonly over: string;

	constructor(r: Runner) {
		this.r = r;
	}

	/** The sessions asked to stop; undefined: nothing holds them now. */
	protected abstract get asked(): string[] | undefined;
	protected abstract saveAsked(sessions: string[]): Promise<void>;
	/** The sessions still to be told to go on. */
	protected abstract get goOn(): string[];
	protected abstract saveGoOn(ids: string[]): Promise<void>;

	/** Recorded before they are asked, so each surely goes on afterwards. */
	async askToStop(ids: string[]) {
		const { asked } = this;
		if (!asked) return;
		const more = ids.filter((id) => !asked.includes(id));
		await this.saveAsked([...asked, ...more]);
		for (const id of more)
			void (async () => {
				await this.r.sessions.setUp(id);
				if (!this.asked || this.r.sessions.state(id) !== "busy") return;
				await this.r.sessions.send(id, this.text);
				this.r.log(`asked ${id} to stop for the ${this.reason}`);
			})().catch((e: Error) =>
				this.r.log(`ask ${id} to stop for the ${this.reason}: ${e.message}`),
			);
	}

	/** Everyone asked to stop, and not told to go on yet. */
	protected get stopped(): string[] {
		return [...new Set([...this.goOn, ...(this.asked ?? [])])];
	}

	protected async goOnLater(ids: string[]) {
		for (const id of ids)
			this.r.quotaWatch.cutOff.set(id, {
				agent: await this.r.sessions.agentIn(id),
				asked: this,
			});
	}

	/** Whether `id` goes on is decided: not asked again at the next start. */
	async wentOn(id: string) {
		if (this.goOn.includes(id))
			await this.saveGoOn(this.goOn.filter((s) => s !== id));
	}
}
