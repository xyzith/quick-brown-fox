/**
 * Which model and effort each kind of work runs with (FOX-356), so none of it
 * hangs on a CLI's default. The rest of the runner and the ticket prompts name
 * only what the work is for (`SessionUse`, `SubagentUse`), never a model.
 */
import type { AgentKind } from "@fox/shared";

/** What a session is for. Any other one (a plain chat, the weekly check, a deploy script) runs with its CLI's defaults. */
export type SessionUse = "ideas" | "planning" | "dispatch" | "art" | "ticket";

/** What a ticket session hands to a subagent. */
export type SubagentUse =
	| "run-tests"
	| "write-tests"
	| "simplify"
	| "review"
	| "cold-read";

interface Models {
	sessions: Record<SessionUse, { model: string; effort: string }>;
	subagents: Record<SubagentUse, string>;
}

/**
 * A column per kind of agent; undefined = its CLI's own defaults. Models are
 * aliases, so a new version is used as soon as the CLI knows it.
 */
const MODELS: Record<AgentKind, Models | undefined> = {
	claude: {
		sessions: {
			ideas: { model: "opus", effort: "high" },
			planning: { model: "opus", effort: "high" },
			dispatch: { model: "opus", effort: "high" },
			art: { model: "opus", effort: "high" },
			ticket: { model: "opus", effort: "medium" },
		},
		subagents: {
			"run-tests": "sonnet",
			"write-tests": "opus",
			simplify: "opus",
			review: "opus",
			"cold-read": "opus",
		},
	},
	grok: undefined,
};

/** The CLI arguments for a session of an agent of `kind`; none = the CLI's defaults. */
export function modelArgs(
	kind: AgentKind,
	use: SessionUse | undefined,
): string[] {
	const m = use && MODELS[kind]?.sessions[use];
	return m ? ["--model", m.model, "--effort", m.effort] : [];
}

/** A step a ticket session hands to a subagent, as its prompt names it. */
export interface SubagentStep {
	use: SubagentUse;
	text: string;
}

/** The prompt's sentence that names the model of each step's subagent; "" = the CLI's default. */
export function subagentModels(
	kind: AgentKind,
	steps: readonly SubagentStep[],
): string {
	const models = MODELS[kind]?.subagents;
	if (!models) return "";
	const byModel = Map.groupBy(steps, (s) => models[s.use]);
	const each = [...byModel].map(
		([model, of]) => `${model} for ${of.map((s) => s.text).join(", ")}`,
	);
	return ` Always give the Agent tool's model parameter (the owner's choice of model for each step): ${each.join("; ")}.`;
}
