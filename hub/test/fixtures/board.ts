/** The page's view of runners and agents (RunnerBoard), for ticket-util tests. */

import {
	type AgentView,
	ALL_CAPS,
	DEFAULT_STOP_THRESHOLDS,
	type RunnerView,
} from "@fox/shared";
import type { RunnerBoard } from "../../web/src/ticket-util.ts";

export const agent = (id: string, o: Partial<AgentView> = {}): AgentView => ({
	id,
	kind: "claude",
	claude: { account: id, email: `${id}@example.com` },
	caps: { tickets: true, chat: true, art: false, draw: false },
	thresholds: { ...DEFAULT_STOP_THRESHOLDS },
	...o,
});
export const runner = (
	id: string,
	agents: AgentView[],
	o: Partial<RunnerView> = {},
): RunnerView => ({
	id,
	name: id.toUpperCase(),
	online: true,
	autoStart: true,
	limit: 1,
	caps: { ...ALL_CAPS },
	agents,
	...o,
});
export const board = (...runners: RunnerView[]): RunnerBoard => ({
	runners,
	order: runners.map((r) => r.id),
	agentOrder: runners.flatMap((r) =>
		r.agents.map((a) => ({ runner: r.id, agent: a.id })),
	),
});
