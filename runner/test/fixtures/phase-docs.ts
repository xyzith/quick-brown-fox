/**
 * FOX-116: a ticket session's prompt as a short skeleton plus phase documents
 * it loads when it reaches each phase, seen from outside: the claude argv
 * (its `--append-system-prompt` and `--plugin-dir`), the Claude Code plugin
 * under that dir (`.claude-plugin/plugin.json`, `skills/<name>/SKILL.md`),
 * and the absolute `.md` paths the skeleton names for Read. The prompts as
 * they were before FOX-116 are committed under `fox116-before/` (generated
 * once from runner/src/manager.ts at the base commit: ticket FOX-9116, base
 * `fox116-base`, repo dir `/srv/fox116-repo`). FOX-124's changes to the
 * feature and bug rules (the last e2e run before handing in is --file) are
 * applied to the feature and bug texts, so they still match word for word;
 * so are FOX-133's (fox-only paths out of the migration, doc check and
 * planner rules, which repo the planner and manager work on), and FOX-191's
 * to every kind's (no full e2e and no baseline, failures that are not the
 * ticket's do not hold up a hand-in), FOX-193's (the Chinese ticket terms in
 * English), FOX-198's (size against a 5-hour total for the planner, only
 * prerequisites checked before building) and FOX-206's (simplify once before
 * the review loop, which runs code-review only). The feature and bug texts also
 * have FOX-285's (which new e2e tests stay is decided before handing in).
 * planner.txt also has FOX-217's
 * reference images rule.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
	type LeadReview,
	PHASES,
	ticketSessionPrompt,
} from "../../src/ticket-prompt.ts";

const BEFORE = join(import.meta.dirname, "fox116-before");
/** The ticket id, base and repo dir the before-texts were made with. */
const BEFORE_ID = "FOX-9116";
const BEFORE_BASE = "fox116-base";
const BEFORE_REPO = "/srv/fox116-repo";

/**
 * A prompt as it was before FOX-116 (`ticket-<kind>-<weight>`, `planner`,
 * `manager`, `language-rule`), with the ticket id, base and repo dir of the
 * test put in place of the ones it was made with.
 */
export function beforePrompt(
	name: string,
	o: { id?: number; base?: string; repoDir?: string } = {},
): string {
	let text = readFileSync(join(BEFORE, `${name}.txt`), "utf8");
	if (o.id !== undefined) text = text.replaceAll(BEFORE_ID, `FOX-${o.id}`);
	if (o.base !== undefined) text = text.replaceAll(BEFORE_BASE, o.base);
	if (o.repoDir !== undefined) text = text.replaceAll(BEFORE_REPO, o.repoDir);
	return text;
}

/**
 * The rules of a prompt: its `- ` lines and its CLI lines (indented
 * `"$FOX_RUNNER_BIN" …`), trimmed.
 */
export const promptRules = (prompt: string): string[] =>
	prompt
		.split("\n")
		.filter((l) => l.startsWith("- ") || /^\s+"\$FOX_RUNNER_BIN"/.test(l))
		.map((l) => l.trim());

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

/** Every phase document's text (the skills' SKILL.md and the md files the skeleton names). */
export const allPhaseText = (d: PhaseDocs): string =>
	[...d.skills.map((s) => s.text), ...d.mdFiles.map((f) => f.text ?? "")].join(
		"\n",
	);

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
