/**
 * FOX-116: a ticket session's prompt as a short skeleton plus phase documents
 * it loads when it reaches each phase, seen from outside: the claude argv
 * (its `--append-system-prompt` and `--plugin-dir`), the Claude Code plugin
 * under that dir (`.claude-plugin/plugin.json`, `skills/<name>/SKILL.md`),
 * and the absolute `.md` paths the skeleton names for Read.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
	type LeadReview,
	PHASES,
	ticketSessionPrompt,
} from "../../src/ticket-prompt.ts";

/** One skill of the runner's plugin. */
export interface PhaseSkill {
	/** Its folder name under skills/. */
	name: string;
	/** Absolute path of its SKILL.md. */
	path: string;
	text: string;
}

/** What a ticket session's argv gives it to load its phases with. */
export interface PhaseDocs {
	/** The `--plugin-dir` value (undefined: none in argv). */
	pluginDir?: string;
	/** plugin.json's name. */
	pluginName?: string;
	skills: PhaseSkill[];
	/** Every absolute `.md` path the skeleton names, with its text (undefined: missing). */
	mdFiles: { path: string; text?: string }[];
}

/** The absolute `.md` paths named in `text`. */
const mdPathsIn = (text: string) => [
	...new Set(
		[...text.matchAll(/(\/[^\s`'"()<>]+?\.md)\b/g)]
			.map((m) => m[1])
			.filter((p) => isAbsolute(p)),
	),
];

/** The plugin and md files a session's argv and skeleton point at. */
export function phaseDocsOf(argv: string[], skeleton: string): PhaseDocs {
	const i = argv.indexOf("--plugin-dir");
	const pluginDir = i >= 0 ? argv[i + 1] : undefined;
	let pluginName: string | undefined;
	const skills: PhaseSkill[] = [];
	if (pluginDir) {
		const manifest = join(pluginDir, ".claude-plugin", "plugin.json");
		if (existsSync(manifest))
			pluginName = (
				JSON.parse(readFileSync(manifest, "utf8")) as { name?: string }
			).name;
		const dir = join(pluginDir, "skills");
		if (existsSync(dir))
			for (const name of readdirSync(dir).sort()) {
				const path = join(dir, name, "SKILL.md");
				if (existsSync(path))
					skills.push({ name, path, text: readFileSync(path, "utf8") });
			}
	}
	const mdFiles = mdPathsIn(skeleton).map((path) => ({
		path,
		text: existsSync(path) ? readFileSync(path, "utf8") : undefined,
	}));
	return { pluginDir, pluginName, skills, mdFiles };
}

/** The text of the review phase's documents: a skill or md file named for review. */
export const reviewPhaseText = (d: PhaseDocs): string =>
	[
		...d.skills.filter((s) => /review/i.test(s.name)).map((s) => s.text),
		...d.mdFiles.filter((f) => /review/i.test(f.path)).map((f) => f.text ?? ""),
	].join("\n");

/**
 * A ticket session's whole prompt as one text: the appended system prompt
 * (language rule and skeleton) followed by every phase document of its
 * `--plugin-dir`, for tests that check a rule is in the prompt wherever it
 * now lives.
 */
export function ticketPromptOf(argv: string[]): string {
	const appended = argv[argv.indexOf("--append-system-prompt") + 1];
	// In the order the session reaches the phases, then onboarding (no phase).
	const order = (name: string) => [...PHASES, "onboarding"].indexOf(name);
	const skills = phaseDocsOf(argv, "").skills.sort(
		(x, y) => order(x.name) - order(y.name),
	);
	return [appended, ...skills.map((s) => s.text)].join("\n");
}

/** The ticket session's skeleton and every phase document as one text (FOX-116), for unit tests of the prompt's rules. */
export function ticketPromptText(ticket: number, o: LeadReview = {}): string {
	const p = ticketSessionPrompt(ticket, o, "/srv/plugin");
	return [p.skeleton, ...PHASES.map((ph) => p.phases[ph]), p.onboarding].join(
		"\n",
	);
}
