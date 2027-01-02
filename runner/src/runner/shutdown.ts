import { readFile } from "node:fs/promises";
import { GO_ON_TEXT, SHUTDOWN_TEXT } from "../quota.ts";
import { Stops } from "./stops.ts";

/** Preparing for the machine's shutdown (FOX-262), and going on after it. */
export class Shutdown extends Stops {
	protected readonly reason = "shutdown";
	protected readonly text = SHUTDOWN_TEXT;
	readonly goOnText = GO_ON_TEXT;
	readonly stoppedFor = "a shutdown";
	readonly over = "the shutdown";
	#bootId = "";

	get preparing(): boolean {
		return this.r.settings.value.shutdown !== undefined;
	}

	protected get asked() {
		return this.r.settings.value.shutdown?.sessions;
	}

	protected saveAsked(sessions: string[]) {
		return this.r.settings.set({
			shutdown: { bootId: this.#bootId, sessions },
		});
	}

	protected get goOn() {
		return this.r.settings.value.goOn ?? [];
	}

	protected saveGoOn(ids: string[]) {
		return this.r.settings.set({ goOn: ids.length ? ids : undefined });
	}

	/** At the runner's start: another boot than the one it prepared in ends it. */
	async open() {
		this.#bootId =
			this.r.o.bootId ??
			(await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
		const { shutdown } = this.r.settings.value;
		if (shutdown && shutdown.bootId !== this.#bootId) {
			this.r.log("the machine is back up: auto-start on again");
			for (const c of this.r.quotaWatch.cutOff.values()) c.asked = this;
			await this.end();
		} else await this.goOnLater(this.goOn);
	}

	/**
	 * No new tickets or test jobs, and every ticket session mid-turn is asked
	 * to stop at its step. Takes over those already asked for an update.
	 */
	async prepare() {
		if (this.preparing) return;
		const { update } = this.r.settings.value;
		await this.r.settings.set({
			autoStart: false,
			shutdown: { bootId: this.#bootId, sessions: update?.sessions ?? [] },
			update: undefined,
		});
		this.r.log("preparing for the machine's shutdown");
		this.r.sendStatus();
		await this.askToStop(await this.r.sessions.ticketTurns());
	}

	/** Auto-start on again; the sessions asked to stop go on. */
	async end() {
		const ids = this.stopped;
		await this.r.settings.set({
			autoStart: true,
			shutdown: undefined,
			goOn: ids.length ? ids : undefined,
		});
		await this.goOnLater(ids);
	}
}
