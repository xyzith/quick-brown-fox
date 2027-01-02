import type { Ticket } from "@fox/shared";
import { waitFor } from "./util.ts";

const LOG_LINES = 15;

/**
 * Waits until ticket `id` is running and `ready` gives something truthy for
 * it; resolves to that. A timeout says where the ticket is stuck: its status,
 * why it is blocked and the last lines of each runner's log (`logs` by name,
 * the arrays the runners still write to).
 */
export function ticketRunning<T>(
	id: number,
	get: () => Ticket | undefined,
	logs: Record<string, readonly string[]>,
	ready: (t: Ticket) => T | undefined | false | Promise<T | undefined | false>,
	ms?: number,
): Promise<T> {
	return waitFor(
		() => {
			const t = get();
			return t?.status === "running" && ready(t);
		},
		() => {
			const t = get();
			const b = t?.blocker;
			return [
				`ticket ${id} running`,
				`status: ${t?.status ?? "no such ticket"}`,
				...(b ? [`blocker: ${b.where}: ${b.need}`] : []),
				...Object.entries(logs).flatMap(([name, log]) => [
					`last log lines of ${name}:`,
					...log.slice(-LOG_LINES).map((l) => `  ${l}`),
				]),
			].join("\n");
		},
		ms,
	);
}
