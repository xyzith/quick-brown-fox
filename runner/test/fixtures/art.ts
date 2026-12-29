/**
 * FOX-176: art tickets as the e2e tests make and run them, in the world of
 * finish-world.ts: a repo with (or without) character settings, one agent
 * that takes art tickets only, and a session whose model is scripted
 * (art-script.mjs, by the `ART <json>` line in the owner's note).
 *
 * What these helpers use of the feature: the agent cap `art` (`caps.art`,
 * PUT body `{art}`); kind `art`; `ticket blocker … --image FILE` (repeated,
 * in number order) kept as `ticket.blocker.images` (ImageAttachment[]);
 * `$FOX_ART_DIR` in the session's env, its folder for originals.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ImageAttachment, Ticket } from "@fox/shared";
import type { DeviceClient } from "../../src/devtools/device.ts";
import type { RunnerOptions } from "../../src/runner.ts";
import { gateAccount, gateRunner } from "./agent-gates.ts";
import { agentPut } from "./agents.ts";
import { type FinishWorld, finishTicket, finishWorld } from "./finish-world.ts";
import { grokAgent, grokIdle, grokRunner } from "./grok.ts";
import { phaseDocsOf } from "./phase-docs.ts";
import { noisyPng } from "./png.mjs";
import { answerReady, sessionInitLine, sessionOut } from "./reassign.ts";
import { git, waitFor } from "./util.ts";

/** Where the seeded AGENTS.md says character settings are. */
export const ART_SETTINGS = "art/characters";
export const ARIA_TEXT = "Aria: long silver hair, green eyes, a blue coat.";

/** Commits an AGENTS.md naming the settings place, and character Aria there. */
async function seedSettings(work: string) {
	await mkdir(join(work, ART_SETTINGS), { recursive: true });
	await writeFile(
		join(work, "AGENTS.md"),
		`# Lamp game\n\nCharacter settings live in ${ART_SETTINGS}/: <name>.md is the text, <name>.png the reference image.\n`,
	);
	await writeFile(join(work, ART_SETTINGS, "aria.md"), `${ARIA_TEXT}\n`);
	await writeFile(
		join(work, ART_SETTINGS, "aria.png"),
		noisyPng(256, 256, 32, 7, [160, 160, 192]),
	);
}

export interface ArtWorld {
	w: FinishWorld;
	d: DeviceClient;
	/** The one agent on NOVA that takes art tickets, and nothing else. */
	agent: string;
}

/** NOVA with one agent of kind `on` that takes art tickets. */
export async function artWorld(
	on: "claude" | "grok" = "claude",
	o: { settings?: boolean; runner?: Partial<RunnerOptions> } = {},
): Promise<ArtWorld> {
	const w = await finishWorld({
		order: ["nova", "rho"],
		seed: o.settings === false ? undefined : seedSettings,
	});
	const { d } = await (on === "grok"
		? grokRunner(w, "nova", o.runner)
		: gateRunner(w, "nova", [gateAccount("1")], o.runner));
	if (on === "grok")
		await agentPut(w.http, "nova", "claude", { tickets: false });
	const agent = on === "grok" ? await grokAgent(w, d, "nova") : "claude";
	await agentPut(w.http, "nova", agent, { art: true, tickets: false });
	return { w, d, agent };
}

/** The scripted session's orders: see art-script.mjs. */
export interface ArtOrder {
	character: string;
	path: string;
	setting?: string;
	quotaSecs?: number;
}

/** A ready art ticket; its session is scripted when `order` is given. */
export async function artReady(
	{ w, d }: Pick<ArtWorld, "w" | "d">,
	title: string,
	o: { order?: ArtOrder; acceptance?: string[] } = {},
): Promise<number> {
	const { id } = w.tickets.create(
		{
			title,
			repo: "fox",
			story: `As the owner, I want ${title}.`,
			acceptance: o.acceptance ?? [
				`Given the finished ticket, Then one 1024x1024 image is at ${o.order?.path ?? "assets/any.png"}`,
			],
			kind: "art",
		},
		"user",
	);
	await answerReady(w, d.key, id, o.order && `ART ${JSON.stringify(o.order)}`);
	return id;
}

/** The images on a ticket's blocker, all static ones. */
export const blockerImages = (t: Ticket) =>
	(t.blocker?.images ?? []) as ImageAttachment[];

/**
 * Ticket `id` stopped on a blocker at `where` and its session's turn is
 * over; resolves to the session's id.
 */
export async function artBlocked(
	{ w, d }: Pick<ArtWorld, "w" | "d">,
	id: number,
	where: string,
): Promise<string> {
	await waitFor(
		() => {
			const t = finishTicket(w, id);
			return t.status === "blocked" && t.blocker?.where === where;
		},
		`ticket ${id} blocked at ${where}`,
		30_000,
	).catch(async (e: Error) => {
		const t = finishTicket(w, id);
		const sid = t.sessions.at(-1);
		const out = sid ? await sessionOut(w, "nova", sid) : "";
		throw new Error(
			`${e.message}: ${t.status} ${t.blocker?.where ?? ""}; ${out.slice(-600)}`,
		);
	});
	const sid = finishTicket(w, id).sessions.at(-1) as string;
	await grokIdle(d, "nova", sid);
	return sid;
}

/** Blocked with round `n`'s candidates. */
export const artRound = (a: Pick<ArtWorld, "w" | "d">, id: number, n: number) =>
	artBlocked(a, id, `art round ${n}`);

/** The owner answers the blocker with `text`. */
export const artReply = (
	{ w, d }: Pick<ArtWorld, "w" | "d">,
	id: number,
	text: string,
) => answerReady(w, d.key, id, text);

/** Ticket `id` handed in; its branch on the canonical copy. */
export async function artHandedIn(w: FinishWorld, id: number): Promise<string> {
	const t = await waitFor(
		() => {
			const now = finishTicket(w, id);
			return now.status === "review" && now.delivery && now;
		},
		`ticket ${id} in review`,
		30_000,
	);
	return (t as Ticket & { delivery: { branch: string } }).delivery.branch;
}

/** The files `branch` changes against main on the canonical copy, sorted. */
export const artChanged = (w: FinishWorld, branch: string) =>
	git(w.up, "diff", "--name-only", `main...${branch}`)
		.split("\n")
		.filter(Boolean)
		.sort();

/** The ticket's progress lines, oldest first. */
export const artProgress = (w: FinishWorld, id: number) =>
	w.tickets
		.events(id)
		.filter((e) => e.kind === "progress")
		.map((e) => e.text);

/**
 * The art flow as a session was told it: its appended prompt (claude) or
 * `--rules` (Grok) and the phase documents, without the onboarding one
 * (that is about a repo's setup, for any kind).
 */
export function artPromptOf(argv: string[]): string {
	const flag = argv.includes("--rules") ? "--rules" : "--append-system-prompt";
	const told = argv[argv.indexOf(flag) + 1];
	const { skills, mdFiles } = phaseDocsOf(argv, told);
	const docs = new Map(
		[...skills, ...mdFiles].map((f) => [f.path, f.text ?? ""]),
	);
	for (const path of docs.keys())
		if (/onboarding/.test(path) || basename(path) === "AGENTS.md")
			docs.delete(path);
	return [told, ...docs.values()].join("\n");
}

/** The art prompt of claude session `sid` on NOVA. */
export const artPrompt = async (w: FinishWorld, sid: string) =>
	artPromptOf((await sessionInitLine(w, "nova", sid)).argv);

/** Some line of `prompt` matches every one of `res`. */
export function toldTo(prompt: string, what: string, ...res: RegExp[]) {
	assert.ok(
		prompt.split("\n").some((l) => res.every((r) => r.test(l))),
		`the prompt says: ${what} (one line matching ${res.join(" ")})`,
	);
}

/** The prompt is the art flow, and asks for no e2e test and no code review. */
export function isArtFlow(prompt: string) {
	toldTo(
		prompt,
		"the flow's steps in order",
		/settings?\b.*\bcandidates\b.*\bpicks?\b.*\bcommit\b.*\bhand(s|ed)?[ -]in\b/i,
	);
	toldTo(prompt, "stop with the images", /ticket blocker\b.*--image\b/);
	toldTo(prompt, "4 candidates by default", /\b(4|four)\b.*candidates/i);
	toldTo(prompt, "originals outside the worktree", /\$FOX_ART_DIR/);
	toldTo(prompt, "confirm each criterion", /ticket ac\b.*--checked/);
	toldTo(prompt, "hand in", /ticket status review/);
	assert.doesNotMatch(prompt, /ticket test e2e|^- RED\b/m);
	for (const l of prompt.split("\n"))
		if (/code-review|\be2e\b/i.test(l))
			assert.match(l, /\b(no|not|never|without|nor)\b/i, `asks for it: ${l}`);
}
