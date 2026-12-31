import type { RunnerEnv } from "./frames.ts";

/** Why no ticket at all can run on a runner with this self-check, if none can. */
export const runnerProblem = (env: RunnerEnv | undefined) =>
	env?.claude ?? env?.sandbox;
