import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isObj, type Obj, quotaRetryAt } from "./events.ts";
import { failureReason } from "./log.ts";
import { readGrok } from "./run.ts";

/** One picture takes about half a minute; a run that hangs is ended after this. */
const DRAW_TIMEOUT_MS = 10 * 60_000;

export interface DrawJob {
	/** Goes to Grok's image tool as it is. */
	prompt: string;
	/** Reference or base pictures, absolute paths. */
	images: readonly string[];
}

/** Grok could not draw because the account's quota is used up. */
export class DrawQuotaError extends Error {
	readonly retryAt: number;
	constructor(message: string, retryAt: number) {
		super(message);
		this.retryAt = retryAt;
	}
}

/** The one image tool call that draws `job`. */
const toolCall = ({ prompt, images }: DrawJob) =>
	images.length
		? {
				name: "image_edit",
				input: { prompt, image: images, aspect_ratio: "auto" },
			}
		: { name: "image_gen", input: { prompt, aspect_ratio: "auto" } };

/**
 * What Grok is told: its CLI has no command that draws, so a one-off run gets
 * only the image tools and the exact input for one call. JSON, so quotes and
 * newlines in the prompt cannot be read as instructions around it.
 */
export function drawInstruction(job: DrawJob): string {
	const { name, input } = toolCall(job);
	return `Call the tool ${name} exactly once, with exactly this JSON as its input. Copy every string character for character: do not translate, shorten, improve or correct anything. After the tool returned, reply with the single word done.\n\n${JSON.stringify(input)}`;
}

const blocks = (o: Obj): Obj[] =>
	isObj(o.message) && Array.isArray(o.message.content)
		? o.message.content.filter(isObj)
		: [];

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((b) => (isObj(b) ? (b.text ?? "") : "")).join("")
			: "";

/**
 * The tool was called with what the session asked for, nothing reworded or
 * left out. Whitespace around the prompt (a heredoc's last newline) is nothing.
 */
function asAsked(use: Obj, job: DrawJob): boolean {
	const input = isObj(use.input) ? use.input : {};
	return (
		typeof input.prompt === "string" &&
		use.name === toolCall(job).name &&
		input.prompt.trim() === job.prompt.trim() &&
		isDeepStrictEqual([input.image ?? []].flat(), job.images)
	);
}

/** Where a successful image tool says it saved the picture. */
function savedAt(result: Obj): string | undefined {
	if (result.is_error === true) return undefined;
	try {
		const o: unknown = JSON.parse(textOf(result.content));
		return isObj(o) && typeof o.path === "string" ? o.path : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The picture in what one run printed. Throws why there is none, a call that
 * changed the job included: such a picture is not what was asked for.
 */
export function drawnPicture(
	lines: readonly Obj[],
	job: DrawJob,
	fallback: string,
): string {
	const uses = new Map<unknown, Obj>();
	let changed = false;
	let toolError = "";
	let last: Obj | undefined;
	for (const o of lines) {
		if (o.type === "result") last = o;
		for (const b of blocks(o)) {
			if (b.type === "tool_use") uses.set(b.id, b);
			if (b.type !== "tool_result") continue;
			const use = uses.get(b.tool_use_id);
			if (!use) continue;
			const path = savedAt(b);
			if (path && asAsked(use, job)) return path;
			if (path) changed = true;
			else toolError = textOf(b.content);
		}
	}
	const errors = Array.isArray(last?.errors) ? last.errors.join("\n") : "";
	// Both: after a failed tool the CLI may only say that it ran out of turns.
	throw new Error(
		[toolError, errors].filter(Boolean).join("\n") ||
			(changed && "Grok changed the prompt or the images; run it again") ||
			(last && last.is_error !== true && "Grok did not draw anything") ||
			fallback,
	);
}

/**
 * Has the Grok agent whose environment is `env` draw one picture; returns the
 * file, in its GROK_HOME. The run is a session of its own, in an empty
 * directory, so no repo's instructions get between the prompt and the tool.
 */
export async function grokDraw(
	bin: string,
	env: Readonly<Record<string, string>>,
	job: DrawJob,
): Promise<string> {
	const since = Date.now();
	const session = randomUUID();
	const cwd = await mkdtemp(join(tmpdir(), "fox-draw-"));
	try {
		const promptFile = join(cwd, "prompt");
		await writeFile(promptFile, drawInstruction(job), { mode: 0o600 });
		const child = spawn(
			bin,
			[
				...["--prompt-file", promptFile, "-s", session],
				...["--output-format", "streaming-messages-json"],
				...["--tools", "image_gen,image_edit", "--max-turns", "3"],
				...["--no-subagents", "--always-approve", "--no-auto-update"],
			],
			{
				cwd,
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, ...env },
			},
		);
		// Not spawn's own timeout: that one keeps running when the CLI is missing.
		const timer = setTimeout(() => child.kill("SIGKILL"), DRAW_TIMEOUT_MS);
		const lines: Obj[] = [];
		const { how, stderr } = await readGrok(child, (o) => lines.push(o));
		clearTimeout(timer);
		try {
			return drawnPicture(lines, job, stderr || how);
		} catch (e) {
			const why = failureReason(
				env.GROK_HOME ?? "",
				session,
				(e as Error).message,
				since,
			);
			const at = quotaRetryAt(why, Date.now());
			throw at === undefined ? new Error(why) : new DrawQuotaError(why, at);
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}
