import type { ProbeCli, Usage } from "../quota-probe.ts";
import { isObj } from "./events.ts";

const INITIALIZE = 1;
const BILLING = 2;

const request = (id: number, method: string, params: object) =>
	`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;

/**
 * Asks the Grok CLI for its account's weekly use (FOX-230) over ACP, with
 * no session and no prompt. `_x.ai/billing` is an internal method of the
 * CLI: a version without it answers an error, which the probe only logs.
 */
export const grokUsage = (
	bin: string,
	env: Record<string, string> | undefined,
): ProbeCli => ({
	command: { bin, env },
	args: ["agent", "--no-leader", "stdio"],
	first: request(INITIALIZE, "initialize", {
		protocolVersion: 1,
		clientCapabilities: {},
	}),
	read: (line, write) => {
		// Its own requests and notifications have a method; answers do not.
		if (!isObj(line) || line.method !== undefined) return undefined;
		if (line.id !== INITIALIZE && line.id !== BILLING) return undefined;
		if (line.error !== undefined)
			throw new Error(
				`${line.id === BILLING ? "_x.ai/billing" : "initialize"}: ${JSON.stringify(line.error)}`,
			);
		if (line.id === BILLING) return parseBilling(line.result);
		write(request(BILLING, "_x.ai/billing", {}));
		return undefined;
	},
});

/** The weekly period as the account's 7-day window. */
export function parseBilling(result: unknown): Usage {
	const r = isObj(result) ? result : {};
	const config = isObj(r.config) ? r.config : {};
	const period = isObj(config.currentPeriod) ? config.currentPeriod : {};
	const resetsAt = Date.parse(String(period.end));
	// Left out in some answers: nothing used yet.
	const percent = config.creditUsagePercent ?? 0;
	if (
		period.type !== "USAGE_PERIOD_TYPE_WEEKLY" ||
		!Number.isFinite(resetsAt) ||
		typeof percent !== "number"
	)
		throw new Error(
			`_x.ai/billing: no weekly use in ${JSON.stringify(result)}`,
		);
	const plan = r.subscription_tier;
	return {
		windows: {
			seven_day: { utilization: percent / 100, resetsAt, status: "allowed" },
		},
		...(typeof plan === "string" && plan && { plan }),
	};
}
