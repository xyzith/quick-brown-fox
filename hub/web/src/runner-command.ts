import type { CommandBodies, RunnerId } from "../../../shared/src/index.ts";
import { emit } from "./ticket-util.ts";

/** A signed command to one runner; answers the ack's result. */
export type RunnerCommand = <
	K extends
		| "runner.login"
		| "runner.autostart"
		| "runner.shutdown"
		| "runner.update"
		| "runner.retention"
		| "agent.add"
		| "agent.label"
		| "agent.delete",
>(
	type: K,
	body: CommandBodies[K],
	timeoutMs?: number,
) => Promise<unknown>;

/** The runner refused a command because it does not know this browser (FOX-344). */
export class NotPairedError extends Error {
	readonly runner: RunnerId;
	constructor(runner: RunnerId, name: string) {
		super(`This browser is not paired with ${name}`);
		this.runner = runner;
	}
}

/** What `fox-runner-error` carries. */
export interface RunnerErrorDetail {
	/** Why it failed ("" = it worked). */
	text: string;
	/** The runner to pair this browser with first, when that is why. */
	pair?: RunnerId;
}

/** Tells the tab how commands ended: every distinct error, or none. */
export function emitErrors(from: HTMLElement, errors: Error[]) {
	emit<RunnerErrorDetail>(from, "fox-runner-error", {
		text: [...new Set(errors.map((e) => e.message))].join("; "),
		pair: errors.find((e) => e instanceof NotPairedError)?.runner,
	});
}

/**
 * Runs a command for `from`; its error goes to the tab's toast (FOX-86) as
 * `fox-runner-error` (no text clears it once one succeeds). Resolves to the
 * ack's result, or undefined when it failed (never rejects).
 */
export async function runCommand(
	from: HTMLElement,
	f: () => Promise<unknown> | undefined,
): Promise<unknown> {
	try {
		const r = await f();
		emitErrors(from, []);
		return r ?? {};
	} catch (e) {
		emitErrors(from, [e as Error]);
		return undefined;
	}
}

declare global {
	interface HTMLElementEventMap {
		"fox-runner-error": CustomEvent<RunnerErrorDetail>;
	}
}
