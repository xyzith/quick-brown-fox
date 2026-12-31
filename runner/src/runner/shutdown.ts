import { readFile } from "node:fs/promises";
import { SHUTDOWN_TEXT } from "../quota.ts";
import type { Runner } from "../runner.ts";

/** Preparing for the machine's shutdown (FOX-262), and going on after it. */
export class Shutdown {
	readonly #r: Runner;

	constructor(r: Runner) {
		this.#r = r;
	}

	#bootId = "";

	get preparing(): boolean {
		return this.#r.settings.value.shutdown !== undefined;
	}

	/** What a shutdown would cut off now; 0 = safe. */
	busyWork(): number {
		return (
			this.#r.sessions.working() +
			(this.#r.starts.starting ? 1 : 0) +
			this.#r.accepts.accepting.size +
			this.#r.testJobs.dailyQueued.size +
			this.#r.testJobs.running.size +
			this.#r.deploys.running
		);
	}

	/** The busy count changed by something the status is not sent for otherwise. */
	busyChanged() {
		if (this.preparing) this.#r.statusChanged();
	}

	/** At the runner's start: another boot than the one it prepared in ends it. */
	async open() {
		this.#bootId =
			this.#r.o.bootId ??
			(await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
		const { shutdown, goOn = [] } = this.#r.settings.value;
		if (shutdown && shutdown.bootId !== this.#bootId) {
			this.#r.log("the machine is back up: auto-start on again");
			for (const c of this.#r.quotaWatch.cutOff.values()) c.shutdown = true;
			await this.end();
		} else await this.#goOnLater(goOn);
	}

	/**
	 * No new tickets or test jobs, and every ticket session mid-turn is asked
	 * to stop at its step.
	 */
	async prepare() {
		if (this.preparing) return;
		await this.#r.settings.set({
			autoStart: false,
			shutdown: { bootId: this.#bootId, sessions: [] },
		});
		this.#r.log("preparing for the machine's shutdown");
		this.#r.sendStatus();
		await this.askToStop(await this.#r.sessions.ticketTurns());
	}

	/** Recorded before they are asked, so each surely goes on afterwards. */
	async askToStop(ids: string[]) {
		const { shutdown } = this.#r.settings.value;
		if (!shutdown) return;
		const asked = ids.filter((id) => !shutdown.sessions.includes(id));
		await this.#r.settings.set({
			shutdown: { ...shutdown, sessions: [...shutdown.sessions, ...asked] },
		});
		for (const id of asked)
			void (async () => {
				await this.#r.sessions.setUp(id);
				if (!this.preparing || this.#r.sessions.state(id) !== "busy") return;
				await this.#r.sessions.send(id, SHUTDOWN_TEXT);
				this.#r.log(`asked ${id} to stop for the shutdown`);
			})().catch((e: Error) =>
				this.#r.log(`ask ${id} to stop for the shutdown: ${e.message}`),
			);
	}

	/** Auto-start on again; the sessions asked to stop go on (QuotaWatch.#resumeCutOff). */
	async end() {
		const { shutdown, goOn = [] } = this.#r.settings.value;
		const ids = [...new Set([...goOn, ...(shutdown?.sessions ?? [])])];
		await this.#r.settings.set({
			autoStart: true,
			shutdown: undefined,
			goOn: ids.length ? ids : undefined,
		});
		await this.#goOnLater(ids);
	}

	async #goOnLater(ids: string[]) {
		for (const id of ids)
			this.#r.quotaWatch.cutOff.set(id, {
				agent: await this.#r.sessions.agentIn(id),
				shutdown: true,
			});
	}

	/** Whether `id` goes on is decided: not asked again at the next start. */
	async wentOn(id: string) {
		const left = this.#r.settings.value.goOn?.filter((s) => s !== id);
		if (left)
			await this.#r.settings.set({ goOn: left.length ? left : undefined });
	}
}
