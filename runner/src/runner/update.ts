import { UPDATE_TEXT, UPDATED_TEXT } from "../quota.ts";
import { Stops } from "./stops.ts";

/**
 * Pausing for the runner's own update (FOX-416): the owner's press stops the
 * ticket sessions at their step, so the runner gets idle and follows the hub
 * (Runner.maybeRestart); they go on once it restarted, or the update was
 * refused or called off.
 */
export class Update extends Stops {
	protected readonly reason = "update";
	protected readonly text = UPDATE_TEXT;
	readonly goOnText = UPDATED_TEXT;
	readonly stoppedFor = "an update";
	readonly over = "the pause for the runner's update";

	get pausing(): boolean {
		return this.r.settings.value.update !== undefined;
	}

	protected get asked() {
		return this.r.settings.value.update?.sessions;
	}

	protected async saveAsked(sessions: string[]) {
		const { update } = this.r.settings.value;
		if (update) await this.r.settings.set({ update: { ...update, sessions } });
	}

	protected get goOn() {
		return this.r.settings.value.goOnUpdated ?? [];
	}

	protected saveGoOn(ids: string[]) {
		return this.r.settings.set({ goOnUpdated: ids.length ? ids : undefined });
	}

	/** At the runner's start: the restart it paused for, or any other, ends it. */
	async open() {
		if (this.pausing) await this.end();
		else await this.goOnLater(this.goOn);
	}

	/** No new tickets or test jobs, and the ticket sessions mid-turn are asked to stop. */
	async pause() {
		if (this.pausing) return;
		if (this.r.shutdown.preparing)
			throw new Error("This runner is preparing to shut down");
		if (!this.r.behind)
			throw new Error("This runner already runs the hub's version");
		const { autoStart } = this.r.settings.value;
		await this.r.settings.set({
			autoStart: false,
			update: { autoStart, sessions: [] },
		});
		this.r.log("pausing ticket sessions to update");
		this.r.followNow();
		this.r.sendStatus();
		await this.askToStop(await this.r.sessions.ticketTurns());
		void this.r.maybeRestart();
	}

	/** Auto-start as it was before the press, or as given; the sessions asked to stop go on. */
	async end(autoStart?: boolean) {
		const { update } = this.r.settings.value;
		if (!update) return;
		const ids = this.stopped;
		await this.r.settings.set({
			autoStart: autoStart ?? update.autoStart,
			update: undefined,
			goOnUpdated: ids.length ? ids : undefined,
		});
		await this.goOnLater(ids);
	}
}
