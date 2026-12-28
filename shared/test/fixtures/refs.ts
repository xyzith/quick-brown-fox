import type { AgentRef, RunnerId } from "../../src/index.ts";

/** An agent order of runners that name no agent, for scheduler tests. */
export const refs = (...runners: RunnerId[]): AgentRef[] =>
	runners.map((runner) => ({ runner }));
