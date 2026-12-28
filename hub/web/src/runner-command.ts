import type { CommandBodies } from "../../../shared/src/index.ts";
import { emit } from "./ticket-util.ts";

/** A signed command to one runner; answers the ack's result. */
export type RunnerCommand = <
	K extends
		| "runner.login"
		| "runner.autostart"
		| "runner.shutdown"
		| "runner.retention"
		| "agent.add"
		| "agent.label"
		| "agent.delete",
>(
	type: K,
	body: CommandBodies[K],
	timeoutMs?: number,
) => Promise<unknown>;

/**
 * Runs a command for `from`; its error goes to the tab's toast (FOX-86) as
 * `fox-runner-error` ("" clears it once one succeeds). Resolves to the
 * ack's result, or undefined when it failed (never rejects).
 */
export async function runCommand(
	from: HTMLElement,
	f: () => Promise<unknown> | undefined,
): Promise<unknown> {
	try {
		const r = await f();
		emit(from, "fox-runner-error", "");
		return r ?? {};
	} catch (e) {
		emit(from, "fox-runner-error", (e as Error).message);
		return undefined;
	}
}

declare global {
	interface HTMLElementEventMap {
		"fox-runner-error": CustomEvent<string>;
	}
}
