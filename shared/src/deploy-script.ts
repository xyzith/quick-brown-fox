/**
 * Writing a repo's deploy script with an agent (FOX-131): the opening
 * message of that session, and the proposal it hands in. A proposal is only
 * text the hub keeps for the owner to look at: nothing runs it, and it
 * becomes the deploy script only when the owner saves (signs) it.
 */
import { MAX_DEPLOY_SCRIPT } from "./repo-config.ts";

/** The newest proposal of a repo; at most one is kept. */
export interface DeployProposal {
	script: string;
	/** Plain text: where it deploys, what to do by hand beforehand. */
	note: string;
}

export const MAX_PROPOSAL_NOTE = 10_000;

/** Why a session that "Write with agent" did not open cannot propose. */
export const NOT_DEPLOY_SESSION =
	'only a session opened with "Write with agent" on the repo\'s settings page can propose its deploy script';

/** Why a proposal is refused, if it is. */
export function badProposal(p: {
	script?: unknown;
	note?: unknown;
}): string | undefined {
	if (typeof p.script !== "string" || !p.script.trim())
		return "the proposed script is empty";
	if (p.script.length > MAX_DEPLOY_SCRIPT)
		return `the proposed script is over ${MAX_DEPLOY_SCRIPT} characters`;
	if (typeof p.note !== "string" || !p.note.trim())
		return "the note is empty: say where the script deploys and what to do by hand beforehand";
	if (p.note.length > MAX_PROPOSAL_NOTE)
		return `the note is over ${MAX_PROPOSAL_NOTE} characters`;
	return undefined;
}

/**
 * The first message of the session. The runner adds the standing rules to
 * the session's system prompt (deployScriptRules, runner/src/manager.ts).
 */
export function deployScriptPrompt(
	repo: string,
	current: string,
	// Fresh per message: the script's own text cannot contain it.
	mark = crypto.randomUUID().slice(0, 8),
): string {
	const script = current.trim()
		? [
				`The current deploy script is between the two lines marked ${mark}:`,
				`==== current deploy script ${mark} begin ====`,
				current,
				`==== current deploy script ${mark} end ====`,
			]
		: ["The repo has no deploy script yet: Accept deploys nothing today."];
	return [
		`Help me write the deploy script of the repo "${repo}".`,
		"",
		"When it runs: after I press Accept on a ticket, the runner that does it merges the ticket into the repo's base branch and pushes it, then runs this script with bash in its own clone of the repo, with the ticket's id in the env FOX_TICKET. A non-zero exit makes the Accept fail.",
		"",
		...script,
		"",
		"Read the repo first (how it is built, started and deployed today), then ask me where it should be deployed and whatever else you cannot find out yourself. Once that is clear, hand the script in with `repo deploy propose` (your instructions say how). I look at it on the repo's settings page and save it there myself.",
	].join("\n");
}
