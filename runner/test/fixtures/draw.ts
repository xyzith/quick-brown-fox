/**
 * FOX-217 helpers: an art ticket whose session has another agent draw, in the
 * world of art.ts (a claude agent with Art on, Grok agents with Draw on).
 *
 * What they use of the feature: `fox-runner ticket draw --prompt TEXT
 * [--image FILE]… --out NAME` with a session's env; the agent cap `draw`
 * (PUT body `{draw}`, `caps.draw`); the fake Grok's `fake-draws.jsonl`, one
 * line per image tool call.
 */
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sniffImage } from "@fox/shared";
import { agentPut } from "./agents.ts";
import { type ArtWorld, artReady, artWorld } from "./art.ts";
import type { FinishWorld } from "./finish-world.ts";
import { FAKE_GROK, type GrokWho, grokAgent, grokHome } from "./grok.ts";
import { noisyPng } from "./png.mjs";
import { runningOn, sessionInitLine } from "./reassign.ts";
import { jsonLines } from "./turns.ts";
import { type RunResult, runnerCli } from "./util.ts";

/** One image tool call of the fake Grok; `images` are base64, in order. */
export interface FakeDraw {
	tool: "image_gen" | "image_edit";
	prompt: string;
	images: string[];
}

/** NOVA's claude agent takes art tickets, and its runner has the fake Grok CLI. */
export const drawWorld = () =>
	artWorld("claude", { runner: { grok: FAKE_GROK } });

/** A logged-in Grok agent on NOVA that takes no ticket; Draw on if `draw`. */
export async function drawAgent(
	{ w, d }: ArtWorld,
	draw: boolean,
	who?: GrokWho,
): Promise<string> {
	const id = await grokAgent(w, d, "nova", who);
	await agentPut(w.http, "nova", id, { tickets: false, art: false, draw });
	return id;
}

/** A running art ticket: its id, its session's env and its art folder. */
export async function drawTicket(a: ArtWorld) {
	const id = await artReady(a, "a picture of a lamp");
	const sid = await runningOn(a.w, id, "nova");
	const env = (await sessionInitLine(a.w, "nova", sid)).foxEnv;
	const dir = env.FOX_ART_DIR;
	assert.ok(dir, "an art ticket's session has $FOX_ART_DIR");
	return { id, env, dir };
}

/** `ticket draw` as the session with `env` runs it; `input` is its stdin, `cwd` the folder it runs in. */
export const ticketDraw = (
	env: Record<string, string>,
	args: string[],
	input?: string,
	cwd?: string,
): Promise<RunResult> =>
	runnerCli(env, ["ticket", "draw", ...args], input, cwd);

/** The image tool calls NOVA's Grok agent `agent` made, in order. */
export async function fakeDraws(
	w: FinishWorld,
	agent: string,
): Promise<FakeDraw[]> {
	const raw = await readFile(
		join(grokHome(w, "nova", agent), "fake-draws.jsonl"),
		"utf8",
	).catch(() => "");
	return jsonLines(raw) as FakeDraw[];
}

/** Two different reference images in `dir`: their paths, and their base64. */
export async function drawReferences(dir: string) {
	const files = ["one", "two"].map((n) => join(dir, `reference-${n}.png`));
	const images = files.map((_, i) => noisyPng(64, 64, 32, i + 1));
	for (const [i, f] of files.entries()) await writeFile(f, images[i]);
	return { files, data: images.map((b) => b.toString("base64")) };
}

/** Everything in `dir`, however deep, sorted. */
export const picturesIn = async (dir: string) =>
	(await readdir(dir, { recursive: true })).sort();

/** `file` holds a PNG or a JPEG. */
export async function isPicture(file: string) {
	const type = sniffImage(await readFile(file));
	assert.ok(
		type === "image/png" || type === "image/jpeg",
		`a picture: ${type}`,
	);
}

/** Fails naming every rule that no line of `prompt` states (all its regexes on one line). */
export function toldAll(prompt: string, rules: Record<string, RegExp[]>) {
	const lines = prompt.split("\n");
	const missing = Object.entries(rules)
		.filter(([, res]) => !lines.some((l) => res.every((r) => r.test(l))))
		.map(([what]) => what);
	assert.deepEqual(missing, [], "rules the prompt does not state");
}
