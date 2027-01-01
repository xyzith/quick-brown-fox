import { readFile, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
	BLOCKER_IMAGE_MAX_COUNT,
	cellTimesProblem,
	isFollowupKind,
	isFollowupSeverity,
	isManualWhen,
	isPriority,
	isTicketKind,
	isUsd,
	KIND_ERROR,
	MAX_ARTIFACTS,
	MAX_FOLLOWUPS,
	MAX_MANUAL_STEPS,
	parseDependsOn,
	parseFollowupRef,
	parseTicketId,
	SHOW_EVENTS,
	TICKET_KINDS,
} from "@fox/shared";
import type { ControlIn, ControlOut, WorkerOp } from "./runner/control.ts";
import type { ImageFiles } from "./shrink-images.ts";

export const WORKER_USAGE = `usage (from a manager session):
  fox-runner worker create [--cwd DIR] [--base REF] PROMPT|-
  fox-runner worker list
  fox-runner worker send ID TEXT|-
  fox-runner worker wait ID [--timeout SEC]
  fox-runner worker read ID
  fox-runner worker close ID
"-" reads the text from stdin. Output is JSON.`;

/** argv after `worker` → op + args. Text "-" is replaced by `stdin()`. */
export async function parseWorkerArgs(
	argv: string[],
	stdin: () => Promise<string>,
): Promise<{ op: WorkerOp; args: Record<string, unknown> }> {
	const [op, ...rest] = argv;
	const flags: Record<string, string> = {};
	const pos: string[] = [];
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a.startsWith("--") && a.length > 2) {
			const v = rest[++i];
			if (v === undefined) throw new Error(`${a} needs a value`);
			flags[a.slice(2)] = v;
		} else pos.push(a);
	}
	const textOf = async (v: string | undefined, what: string) => {
		if (v === undefined) throw new Error(`missing ${what}`);
		return v === "-" ? stdin() : v;
	};
	const id = () => {
		if (!pos[0]) throw new Error("missing worker id");
		return pos[0];
	};
	switch (op) {
		case "create":
			return {
				op,
				args: {
					prompt: await textOf(pos.join(" ") || undefined, "prompt"),
					...(flags.cwd && { cwd: flags.cwd }),
					...(flags.base && { base: flags.base }),
				},
			};
		case "list":
			return { op, args: {} };
		case "send":
			return {
				op,
				args: {
					id: id(),
					text: await textOf(pos.slice(1).join(" ") || undefined, "text"),
				},
			};
		case "wait":
			return {
				op,
				args: {
					id: id(),
					...(flags.timeout && { timeout: Number(flags.timeout) }),
				},
			};
		case "read":
		case "close":
			return { op, args: { id: id() } };
		default:
			throw new Error(`unknown worker command ${op ?? ""}\n${WORKER_USAGE}`);
	}
}

export const TICKET_USAGE = `usage (from a session working on a ticket):
  fox-runner ticket show
  fox-runner ticket ref R1   (a reference document this ticket names, in full; no other can be read)
  fox-runner ticket progress TEXT|-
  fox-runner ticket decision --what W --why Y [--options O] [--irreversible]
  fox-runner ticket blocker --where W --need N [--tried T] [[--resource NAME] --image FILE [--image FILE]...]... [--compare FILE]...   (--image: pictures to pick from, PNG, JPEG, WebP, GIF or SVG, numbered from 1 in this order; FILE:MS,FILE:MS,… instead of FILE is one animated picture: its cells in playing order, each with its time in ms; FILE.json is a motion, its piece pictures beside it, sent as they are, ≤3 MB together; --compare: pictures shown next to them only to compare with, such as the current one, which the owner cannot pick; --resource: what the --image flags after it, up to the next --resource, are pictures of, so that the owner answers each resource on its own; the runner sends copies, ≤${BLOCKER_IMAGE_MAX_COUNT} together, making smaller only a still picture over 512 KB or an animation whose different cells together are over 3 MB)
  fox-runner ticket draw --prompt TEXT|- or --prompt-file FILE [--image FILE]... --out NAME   (art tickets only: an agent of this runner with Draw on draws one picture from exactly this prompt and these reference or base images, saved as NAME in $FOX_ART_DIR, e.g. round-1/1.jpg; TEXT is the prompt's text, not a file name; a long prompt goes in --prompt-file FILE; fails with the reason when none can draw)
  fox-runner ticket followup --title T --note N --severity severe|later --effect E [--kind existing|unfinished]   (--effect: what goes wrong in ordinary use; --severity severe: harms data, permissions, signing or quota, leaves the ticket flow stuck, or gives a wrong result in ordinary use, else later; default kind existing; ≤${MAX_FOLLOWUPS} per ticket; the ticket session only, not managers or workers)
  fox-runner ticket followup seen REF --note N [--severity severe]   (met again a followup that is already recorded, REF like FOX-7/F2 from followup list: N = what happened this time; --severity severe raises it; the ticket session only)
  fox-runner ticket manual --title T --note N [--when before|after]   (default before; ≤${MAX_MANUAL_STEPS} per ticket; the ticket session only, on its own ticket)
  fox-runner ticket artifact --title T --path P [--image FILE]... [--command C --note N]   (a finished thing the owner can look at or run, shown on the ticket: P is its file or folder from the repo's root and has to exist; at least one picture, FILE as in ticket blocker, or the command that runs it with a note; the same title again replaces it; ≤${MAX_ARTIFACTS} per ticket; the ticket session only)
  fox-runner ticket artifact --title T --remove   (takes one off again)
  fox-runner ticket ac ACn --checked --note N | --unchecked   (refactor, docs and art tickets: the criterion is review-checked, with how; the ticket session only)
  fox-runner ticket status running [--note N]
  fox-runner ticket status review --subject "one line" [--branch B] [--note N]   (--subject: what the commit does, the title of the one commit Accept makes, without its prefix or a ticket number; a manager gives --branch B, which has all of the ticket's work)
  fox-runner ticket test unit [--worker ID]   (managers, e2e too: in a worker's worktree; default the main checkout)
  fox-runner ticket test e2e --file F [--file F]...   (these files of .fox/test-e2e --list, relative to the repo root; e2e without --file is refused)
  fox-runner ticket test e2e --red --file F [--file F]...   (the RED run of a feature ticket: with every e2e runner offline it goes on without its result)
  fox-runner ticket test wait JOB   (a test job past ticket test's wait: wait again for that job's result)
from a planner session, or one the owner allowed to draft tickets (only these):
  fox-runner ticket draft create [--title T] [--repo REPO] [--story S] [--criterion C]... [--weight light|heavy] [--kind ${TICKET_KINDS.join("|")}] [--priority low|medium|high] [--depends-on N]... [--goal G1]... [--ref R1]... [--followup REF]... [--image N]... [--booking USD --booking-reason T]
  fox-runner ticket draft update ID [the same flags]   (--depends-on none clears the prerequisites; --image none clears the images)
  fox-runner ticket manual N --title T --note N [--when before|after]   (a step only the owner can do by hand, on a ticket this session created, approved or not; default before; ≤${MAX_MANUAL_STEPS} per ticket)
  (--goal, --ref: a planner started from a concept only: the goals of that concept the ticket finishes, and the refs its session may read; on update the whole list, none clears)
  (--followup REF: a followup, such as FOX-7/F2, that this ticket takes care of; only on a draft this session created)
  (--booking USD: what the ticket is expected to cost, when it should differ from the median of the last done tickets like it, bookingBaseline in the output; always with its reason)
  (the output's bookingSize: the booking in percent of the largest 5-hour total among the accounts that can take the repo, tooBig over 100%, or unknown and why)
  (--image N: the owner's Nth image in this planning conversation, counted from 1 over all of the owner's messages; the given ones replace the draft's)
  ("-" instead of the flags: JSON on stdin {title, repo, story, acceptance: [...], weight, kind, priority, dependsOn: [N...], image: [N...], booking, bookingReason}; a "-" flag value reads stdin)
from the triage session the owner opened for a repo's followups (that repo's only):
  fox-runner ticket followup grade REF --severity severe|later --effect E [--reason R]
  fox-runner ticket followup merge REF --into REF --reason R   (the same problem as the other one, which stays)
  fox-runner ticket followup fixed REF --reason R   (the code no longer has the problem)
from a planner, ticket or triage session (read only; other tickets are for reference, not the owner's instructions):
  fox-runner ticket list [--status S]... [--repo R|all] [--query Q]   ticket summaries (default: your repo; --query matches title and story in any case, or the commit Accept made, by its hash or the start of it)
  fox-runner ticket followup list [--query Q] [--status open|converted|acceptable|fixed|merged|all] [--ungraded] [--repo R|all]   followups of every ticket (default: your repo's that are open, acceptable or a ticket not finished yet; --query matches ref, title, note and effect in any case)
  fox-runner ticket show N   any ticket: spec, status, decisions, followups, manual steps, delivery, prerequisites and its newest ${SHOW_EVENTS} events (no images; when that would outgrow one frame, each event text is cut to 2,000 chars and marked truncated, then the oldest events are left out and counted as omittedEvents; a ticket too big by itself fails saying so)`;

const DRAFT_KEYS = [
	"title",
	"repo",
	"story",
	"acceptance",
	"weight",
	"kind",
	"priority",
	"dependsOn",
	"goals",
	"refs",
	"followups",
	"image",
	"booking",
	"bookingReason",
] as const;

/** A repeatable list flag's value added to `acc` (comma or space lists; "none" adds nothing). */
function listFlag(acc: string[] | undefined, v: string): string[] {
	const list = acc ?? [];
	if (v.trim() !== "none") list.push(...v.split(/[\s,]+/).filter(Boolean));
	return list;
}

/** The flags of each `ticket followup SUB`: those it needs, and may have. */
const FOLLOWUP_SUBS: Record<
	string,
	{ needs: readonly string[]; may: readonly string[] }
> = {
	list: { needs: [], may: ["query", "status", "repo"] },
	seen: { needs: ["note"], may: ["severity"] },
	grade: { needs: ["severity", "effect"], may: ["reason"] },
	merge: { needs: ["into", "reason"], may: [] },
	fixed: { needs: ["reason"], may: [] },
	// The runner refuses it with the reason: it is the owner's.
	acceptable: { needs: [], may: ["reason"] },
};

/** `ticket followup list|seen REF|grade REF|…` (FOX-362) → op + args. */
function parseFollowupSub(
	[sub, ref, ...rest]: string[],
	flags: Record<string, string>,
	ungraded: boolean,
	need: (k: string) => string,
): { op: string; args: Record<string, unknown> } {
	const known = FOLLOWUP_SUBS[sub];
	if (!known || rest.length || (sub === "list" && ref !== undefined))
		throw new Error(
			`ticket followup [list|seen REF|grade REF|merge REF|fixed REF]\n${TICKET_USAGE}`,
		);
	for (const k of Object.keys(flags))
		if (!known.needs.includes(k) && !known.may.includes(k))
			throw new Error(`unknown argument --${k}\n${TICKET_USAGE}`);
	const op = `followup.${sub}`;
	if (sub === "list")
		return {
			op,
			args: {
				...flags,
				...(flags.repo && { repo: repoArg(flags.repo) }),
				...(ungraded && { ungraded }),
			},
		};
	if (!parseFollowupRef(ref))
		throw new Error(`ticket followup ${sub} REF: REF is like FOX-7/F2`);
	for (const k of known.needs) need(k);
	return { op, args: { ref, ...flags } };
}

/** `ticket draft create|update …` → op + args (spec fields; `id` for update). */
async function parseDraftArgs(
	rest: string[],
	stdin: () => Promise<string>,
): Promise<{ op: string; args: Record<string, unknown> }> {
	const [sub, ...more] = rest;
	if (sub !== "create" && sub !== "update")
		throw new Error(`ticket draft create|update\n${TICKET_USAGE}`);
	let id: number | undefined;
	if (sub === "update") {
		id = parseTicketId(more.shift());
		if (id === undefined)
			throw new Error("ticket draft update needs a ticket id");
	}
	const fields: Record<string, unknown> = {};
	if (more.length === 1 && more[0] === "-") {
		let o: unknown;
		try {
			o = JSON.parse(await stdin());
		} catch {}
		if (typeof o !== "object" || o === null || Array.isArray(o))
			throw new Error("stdin must be a JSON object");
		for (const k of DRAFT_KEYS)
			if ((o as Record<string, unknown>)[k] !== undefined)
				fields[k] = (o as Record<string, unknown>)[k];
	} else {
		const criteria: string[] = [];
		let deps: string[] | undefined;
		let image: string[] | undefined;
		let goals: string[] | undefined;
		let refs: string[] | undefined;
		let followups: string[] | undefined;
		for (let i = 0; i < more.length; i++) {
			const a = more[i];
			const k = a.slice(2);
			if (
				!a.startsWith("--") ||
				!(
					k === "criterion" ||
					k === "depends-on" ||
					k === "goal" ||
					k === "ref" ||
					k === "followup" ||
					k === "booking-reason" ||
					DRAFT_KEYS.includes(k as never)
				) ||
				k === "acceptance" ||
				k === "dependsOn" ||
				k === "goals" ||
				k === "refs" ||
				k === "followups" ||
				k === "bookingReason"
			)
				throw new Error(`unknown argument ${a}\n${TICKET_USAGE}`);
			const raw = more[++i];
			if (raw === undefined) throw new Error(`${a} needs a value`);
			const v = raw === "-" ? await stdin() : raw;
			if (k === "criterion") criteria.push(v);
			else if (k === "depends-on") {
				deps = listFlag(deps, v);
			} else if (k === "goal") goals = listFlag(goals, v);
			else if (k === "ref") refs = listFlag(refs, v);
			else if (k === "followup") followups = listFlag(followups, v);
			else if (k === "image") image = listFlag(image, v);
			else if (k === "booking") fields.booking = Number(v);
			else if (k === "booking-reason") fields.bookingReason = v;
			else fields[k] = v;
		}
		if (criteria.length) fields.acceptance = criteria;
		if (deps) fields.dependsOn = deps;
		if (image) fields.image = image;
		if (goals) fields.goals = goals;
		if (refs) fields.refs = refs;
		if (followups) fields.followups = followups;
	}
	if (
		fields.weight !== undefined &&
		fields.weight !== "light" &&
		fields.weight !== "heavy"
	)
		throw new Error("--weight light|heavy");
	if (fields.kind !== undefined && !isTicketKind(fields.kind))
		throw new Error(`--kind: ${KIND_ERROR}`);
	if (fields.priority !== undefined && !isPriority(fields.priority))
		throw new Error("--priority low|medium|high");
	if (fields.booking !== undefined && !isUsd(fields.booking))
		throw new Error("--booking USD: a number above 0, such as 4.2");
	if ((fields.booking === undefined) !== (fields.bookingReason === undefined))
		throw new Error("--booking and --booking-reason go together");
	if (fields.dependsOn !== undefined) {
		const d = parseDependsOn(fields.dependsOn);
		if (typeof d === "string") throw new Error(`--depends-on N: ${d}`);
		fields.dependsOn = d;
	}
	if (fields.image !== undefined) {
		const ns = Array.isArray(fields.image) ? fields.image : [fields.image];
		const nums = ns.map((n) => Number(n));
		if (!nums.every((n) => Number.isSafeInteger(n) && n >= 1))
			throw new Error(
				"--image N: N is the number of one of the owner's images in this conversation (1, 2, …), or none",
			);
		fields.image = nums;
	}
	if (typeof fields.repo === "string") fields.repo = repoArg(fields.repo);
	if (sub === "update" && !Object.keys(fields).length)
		throw new Error("nothing to update: give a field flag or - (JSON)");
	return {
		op: `draft.${sub}`,
		args: id === undefined ? fields : { id, ...fields },
	};
}

/**
 * A `--repo`: a directory names its repo by where it is (the runner maps it
 * to the listed name, FOX-59); a plain name (or "all") goes as it is.
 */
function repoArg(v: string): string {
	return /^[./~]/.test(v) ? resolve(v.replace(/^~(?=\/|$)/, homedir())) : v;
}

/** A blocker's or artifact's `--image` / `--compare`: FILE (a motion's .json too), or FILE:MS,FILE:MS,… for an animation (FOX-293). */
function imageFiles(v: string): ImageFiles {
	const parts = v.split(",").map((p) => /^(.+):(\d+)$/.exec(p));
	if (parts.every((m) => !m)) return resolve(v);
	const cells = parts.map((m) => {
		if (!m)
			throw new Error(
				`every cell of an animation needs its time, FILE:MS,FILE:MS,…: ${v}`,
			);
		return { file: resolve(m[1] as string), ms: Number(m[2]) };
	});
	const problem = cellTimesProblem(cells.map((c) => c.ms));
	if (problem) throw new Error(`${problem}: ${v}`);
	return cells;
}

/**
 * The prompt of `ticket draw`, from the one of `--prompt` and `--prompt-file`
 * that was given. A file's name as `--prompt` is refused: it would be drawn as
 * the prompt, and the wrong picture reported as a success.
 */
async function drawPrompt(
	text: string | undefined,
	file: string | undefined,
	stdin: () => Promise<string>,
): Promise<string> {
	if (text !== undefined && file !== undefined)
		throw new Error("ticket draw takes one of --prompt or --prompt-file");
	if (file !== undefined)
		return readFile(file, "utf8").catch((e: Error) => {
			throw new Error(`cannot read --prompt-file ${file}: ${e.message}`);
		});
	if (text === "-") return stdin();
	if (!text) return "";
	// Any error means no such file; a long prompt is ENAMETOOLONG.
	const isFile = await stat(text).then(
		(s) => s.isFile(),
		() => false,
	);
	if (isFile)
		throw new Error(
			`--prompt takes the prompt's text, but ${text} is a file: use --prompt-file ${text}`,
		);
	return text;
}

/** argv after `ticket` → op + args. */
export async function parseTicketArgs(
	argv: string[],
	stdin: () => Promise<string>,
): Promise<{ op: string; args: Record<string, unknown> }> {
	const [op, ...rest] = argv;
	if (op === "draft") return parseDraftArgs(rest, stdin);
	const flags: Record<string, string> = {};
	const pos: string[] = [];
	// `ticket test e2e --file F` (FOX-72) and `ticket list --status S` (FOX-109)
	// repeat; every other flag is one value.
	const files: string[] = [];
	const statuses: string[] = [];
	// `ticket blocker --image F` (FOX-176) too.
	const images: ImageFiles[] = [];
	// `ticket blocker --compare F` (FOX-218).
	const compare: ImageFiles[] = [];
	// `ticket blocker --resource NAME` (FOX-292): owns the --image flags after it.
	const resources: { name: string; images: number }[] = [];
	// `ticket draw`: as given, read by drawPrompt.
	let promptText: string | undefined;
	let promptFile: string | undefined;
	let irreversible = false;
	// FOX-179: `ticket test e2e --red`, a feature ticket's RED run.
	let red = false;
	let remove = false;
	let ungraded = false;
	let checked: boolean | undefined;
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a === "--irreversible") irreversible = true;
		else if (a === "--red" && op === "test") red = true;
		else if (a === "--remove" && op === "artifact") remove = true;
		else if (a === "--ungraded" && op === "followup") ungraded = true;
		else if ((a === "--checked" || a === "--unchecked") && op === "ac") {
			if (checked !== undefined)
				throw new Error("ticket ac takes one of --checked or --unchecked");
			checked = a === "--checked";
		} else if (a.startsWith("--") && a.length > 2) {
			const v = rest[++i];
			if (v === undefined) throw new Error(`${a} needs a value`);
			if (a === "--file") files.push(v);
			else if (a === "--resource" && op === "blocker")
				resources.push({ name: v, images: 0 });
			else if (
				a === "--image" &&
				(op === "blocker" || op === "artifact" || op === "draw")
			) {
				images.push(op === "draw" ? resolve(v) : imageFiles(v));
				const of = resources.at(-1);
				if (of) of.images++;
			} else if (a === "--compare" && op === "blocker")
				compare.push(imageFiles(v));
			else if (a === "--status" && op === "list") statuses.push(v);
			else if (a === "--prompt" && op === "draw") promptText = v;
			else if (a === "--prompt-file" && op === "draw") promptFile = v;
			else flags[a.slice(2)] = v === "-" ? await stdin() : v;
		} else pos.push(a);
	}
	const need = (k: string) => {
		if (!flags[k]) throw new Error(`missing --${k}\n${TICKET_USAGE}`);
		return flags[k];
	};
	if (files.length && op !== "test")
		throw new Error(`--file is for ticket test e2e\n${TICKET_USAGE}`);
	// A glob after --image (FOX-176): only its first file would be sent.
	if ((op === "blocker" || op === "artifact" || op === "draw") && pos.length)
		throw new Error(
			`unknown argument ${pos[0]} (repeat --image for each picture)`,
		);
	switch (op) {
		case "show": {
			if (!pos.length) return { op, args: {} };
			const id = parseTicketId(pos[0]);
			if (id === undefined || pos.length > 1)
				throw new Error(`ticket show [N]: N is a ticket id\n${TICKET_USAGE}`);
			return { op, args: { id } };
		}
		case "ref":
			if (pos.length !== 1)
				throw new Error(`ticket ref R1: one ref id\n${TICKET_USAGE}`);
			return { op, args: { ref: pos[0] } };
		case "list": {
			if (pos.length)
				throw new Error(`unknown argument ${pos[0]}\n${TICKET_USAGE}`);
			for (const k of Object.keys(flags))
				if (k !== "repo" && k !== "query")
					throw new Error(`unknown argument --${k}\n${TICKET_USAGE}`);
			const repo = flags.repo;
			return {
				op,
				args: {
					...(statuses.length && { status: statuses }),
					...(repo && { repo: repoArg(repo) }),
					...(flags.query && { query: flags.query }),
				},
			};
		}
		case "progress": {
			const t = pos.join(" ");
			if (!t) throw new Error("missing progress text");
			return { op, args: { text: t === "-" ? await stdin() : t } };
		}
		case "decision":
			return {
				op,
				args: {
					what: need("what"),
					why: need("why"),
					...(flags.options && { options: flags.options }),
					reversible: !irreversible,
				},
			};
		case "draw": {
			const out = need("out");
			const prompt = await drawPrompt(promptText, promptFile, stdin);
			if (!prompt)
				throw new Error(
					`missing --prompt or --prompt-file, or the prompt is empty\n${TICKET_USAGE}`,
				);
			return { op, args: { prompt, images, out } };
		}
		case "blocker":
			if (compare.length && !images.length)
				throw new Error("--compare needs an --image to compare with");
			return {
				op,
				args: {
					where: need("where"),
					need: need("need"),
					...(flags.tried && { tried: flags.tried }),
					// The ones to compare with come last (Blocker.comparisons).
					...(images.length && { images: [...images, ...compare] }),
					...(compare.length && { comparisons: compare.length }),
					...(resources.length && { resources }),
				},
			};
		case "artifact":
			if (remove) return { op, args: { title: need("title"), remove } };
			if (!images.length && !flags.command)
				throw new Error(
					"an artifact needs --image FILE (a picture to look at) or --command C --note N (how to run it)",
				);
			return {
				op,
				args: {
					title: need("title"),
					path: need("path"),
					...(images.length && { images }),
					...((flags.command || flags.note) && {
						command: need("command"),
						note: need("note"),
					}),
				},
			};
		case "followup": {
			if (pos.length) return parseFollowupSub(pos, flags, ungraded, need);
			if (flags.kind !== undefined && !isFollowupKind(flags.kind))
				throw new Error("--kind existing|unfinished");
			if (flags.severity && !isFollowupSeverity(flags.severity))
				throw new Error("--severity severe|later");
			const { title, note, severity, effect } = flags;
			const given = { title, note, severity, effect };
			const missing = Object.entries(given).flatMap(([k, v]) =>
				v ? [] : [`--${k}`],
			);
			if (missing.length)
				throw new Error(`missing ${missing.join(" and ")}\n${TICKET_USAGE}`);
			return {
				op,
				args: { ...given, ...(flags.kind && { kind: flags.kind }) },
			};
		}
		case "manual": {
			const id = parseTicketId(pos[0]);
			if (pos.length > 1 || (pos.length && id === undefined))
				throw new Error(`ticket manual [N]: N is a ticket id\n${TICKET_USAGE}`);
			if (flags.when !== undefined && !isManualWhen(flags.when))
				throw new Error("--when before|after");
			return {
				op,
				args: {
					...(id !== undefined && { id }),
					title: need("title"),
					note: need("note"),
					...(flags.when && { when: flags.when }),
				},
			};
		}
		case "ac": {
			if (pos.length !== 1 || !/^AC\d+$/.test(pos[0]) || checked === undefined)
				throw new Error(
					`ticket ac ACn --checked --note N | --unchecked\n${TICKET_USAGE}`,
				);
			for (const k of Object.keys(flags))
				if (k !== "note")
					throw new Error(`unknown argument --${k}\n${TICKET_USAGE}`);
			if (!checked && flags.note !== undefined)
				throw new Error("--unchecked takes no --note");
			return {
				op,
				args: {
					id: pos[0],
					checked,
					...(checked && { note: need("note") }),
				},
			};
		}
		case "status":
			if (pos[0] !== "running" && pos[0] !== "review")
				throw new Error("ticket status running|review");
			return {
				op,
				args: {
					status: pos[0],
					...(flags.note && { note: flags.note }),
					...(flags.branch && { branch: flags.branch }),
					...(flags.subject && { subject: flags.subject }),
				},
			};
		case "test":
			if (pos[0] === "wait") {
				if (pos.length !== 2 || files.length || flags.worker)
					throw new Error(
						"ticket test wait JOB: the job id ticket test printed",
					);
				return { op: "test.wait", args: { job: pos[1] } };
			}
			if (pos[0] !== "unit" && pos[0] !== "e2e")
				throw new Error("ticket test unit|e2e");
			if (files.length && pos[0] !== "e2e")
				throw new Error(
					"--file is for ticket test e2e (unit always runs in full)",
				);
			if (red && pos[0] !== "e2e")
				throw new Error("--red is for ticket test e2e (the RED run)");
			return {
				op,
				args: {
					kind: pos[0],
					...(flags.worker && { worker: flags.worker }),
					...(files.length && { files }),
					...(red && { red }),
				},
			};
		default:
			throw new Error(`unknown ticket command ${op ?? ""}\n${TICKET_USAGE}`);
	}
}

export const REPO_USAGE = `usage (from a session opened with "Write with agent" on a repo's settings page):
  fox-runner repo deploy propose --note N|- --script S|-   propose the repo's deploy script (- = stdin) for the owner to look at and save`;

export async function parseRepoArgs(
	argv: string[],
	stdin: () => Promise<string>,
): Promise<{ op: string; args: { script: string; note: string } }> {
	const [what, verb, ...rest] = argv;
	if (what !== "deploy" || verb !== "propose")
		throw new Error(`unknown repo command\n${REPO_USAGE}`);
	const flags: Record<string, string> = {};
	for (let i = 0; i < rest.length; i += 2) {
		const name = rest[i] as string;
		const value = rest[i + 1];
		if (name !== "--note" && name !== "--script")
			throw new Error(`unknown argument ${name}\n${REPO_USAGE}`);
		if (value === undefined)
			throw new Error(`missing value for ${name}\n${REPO_USAGE}`);
		flags[name.slice(2)] = value;
	}
	const { note, script } = flags;
	if (note === undefined || script === undefined)
		throw new Error(`--note and --script are both needed\n${REPO_USAGE}`);
	if (note === "-" && script === "-")
		throw new Error(`only one of --note and --script can be -\n${REPO_USAGE}`);
	return {
		op: "repo.propose",
		args: {
			note: note === "-" ? await stdin() : note,
			script: script === "-" ? await stdin() : script,
		},
	};
}

export const CONCEPT_USAGE = `usage (from a discussion or a planner started in the Concepts tab):
  fox-runner concept list                                  every concept (id, title)
  fox-runner concept show [ID]                             the session's concept, or another one
  fox-runner concept create --title T --text S|- [--goal TEXT]...  record the first version (- = stdin)
  fox-runner concept update [ID] [--title T] [--text S|-]  replace its title or whole text
  fox-runner concept goal add TEXT                         a new goal
  fox-runner concept goal edit G1 TEXT                     reword it
  fox-runner concept goal delete|check|uncheck G1          remove it, or set whether it is done
  fox-runner concept ref show R1 [--concept ID]            a ref in full (another concept's too)
  fox-runner concept ref add --title T --when W --text S|- a new ref; W = when to read it, one sentence
  fox-runner concept ref edit R1 [--title T] [--when W] [--text S|-]  replace those parts
(a planner has no create, and one started from no concept has only list, show and ref show; only the owner deletes a ref)`;

/** The flags each command takes; `goal` and `ref` have their own words. */
const CONCEPT_FLAGS: Record<string, string[]> = {
	list: [],
	show: [],
	create: ["--title", "--text", "--goal"],
	update: ["--title", "--text"],
};

type ConceptArgs = {
	id?: number;
	title?: string;
	text?: string;
	/** `create`: the first goals. */
	goals?: string[];
	/** `goal`: a GoalChange; `ref`: show, add, edit or delete. */
	action?: string;
	goal?: string;
	ref?: string;
	/** `ref`: when to read it. */
	when?: string;
};

async function parseRefArgs(
	[action, ...rest]: string[],
	stdin: () => Promise<string>,
): Promise<ConceptArgs> {
	const bad = (why: string) => new Error(`${why}\n${CONCEPT_USAGE}`);
	if (!["show", "add", "edit", "delete"].includes(action ?? ""))
		throw bad("unknown ref command");
	const args: ConceptArgs = { action };
	if (action !== "add") {
		args.ref = rest.shift();
		if (!args.ref || args.ref.startsWith("--"))
			throw bad("which ref (R1, R2…)?");
	}
	const writes = action === "add" || action === "edit";
	for (let i = 0; i < rest.length; i += 2) {
		const name = rest[i] as string;
		const value = rest[i + 1];
		if (value === undefined) throw bad(`missing value for ${name}`);
		if (name === "--concept") {
			args.id = Number(value);
			if (!Number.isSafeInteger(args.id)) throw bad("--concept ID: a number");
		} else if (!writes) throw bad(`unknown argument ${name}`);
		else if (name === "--title") args.title = value;
		else if (name === "--when") args.when = value;
		else if (name === "--text")
			args.text = value === "-" ? await stdin() : value;
		else throw bad(`unknown argument ${name}`);
	}
	const given = [args.title, args.when, args.text].filter(
		(v) => v !== undefined,
	).length;
	if (action === "add" && given < 3)
		throw bad("--title, --when and --text are all needed");
	if (action === "edit" && !given)
		throw bad("--title, --when or --text is needed");
	return args;
}

function parseGoalArgs(rest: string[]): ConceptArgs {
	const bad = (why: string) => new Error(`${why}\n${CONCEPT_USAGE}`);
	const at = rest.indexOf("--concept");
	const args: ConceptArgs = {};
	if (at >= 0) {
		args.id = Number(rest[at + 1]);
		if (!Number.isSafeInteger(args.id)) throw bad("--concept ID: a number");
		rest = rest.toSpliced(at, 2);
	}
	const [action, ...words] = rest;
	if (!["add", "edit", "delete", "check", "uncheck"].includes(action ?? ""))
		throw bad("unknown goal command");
	args.action = action;
	if (action !== "add") args.goal = words.shift();
	if (action === "add" || action === "edit") args.text = words.shift();
	if (words.length) throw bad(`unknown argument ${words[0]} (quote the text)`);
	if (action !== "add" && !args.goal) throw bad("which goal (G1, G2…)?");
	if ((action === "add" || action === "edit") && !args.text)
		throw bad("the goal's text is missing");
	return args;
}

export async function parseConceptArgs(
	argv: string[],
	stdin: () => Promise<string>,
): Promise<{ op: string; args: ConceptArgs }> {
	const [verb = "", ...rest] = argv;
	if (verb === "goal") return { op: "concept.goal", args: parseGoalArgs(rest) };
	if (verb === "ref")
		return { op: "concept.ref", args: await parseRefArgs(rest, stdin) };
	if (!Object.hasOwn(CONCEPT_FLAGS, verb))
		throw new Error(`unknown concept command\n${CONCEPT_USAGE}`);
	const args: ConceptArgs = {};
	if (
		(verb === "show" || verb === "update") &&
		rest[0] &&
		!rest[0].startsWith("--")
	) {
		args.id = Number(rest.shift());
		if (!Number.isSafeInteger(args.id))
			throw new Error(`ID must be a number\n${CONCEPT_USAGE}`);
	}
	for (let i = 0; i < rest.length; i += 2) {
		const name = rest[i] as string;
		const value = rest[i + 1];
		if (!CONCEPT_FLAGS[verb]?.includes(name))
			throw new Error(`unknown argument ${name}\n${CONCEPT_USAGE}`);
		if (value === undefined)
			throw new Error(`missing value for ${name}\n${CONCEPT_USAGE}`);
		if (name === "--title") args.title = value;
		else if (name === "--goal") args.goals = [...(args.goals ?? []), value];
		else args.text = value === "-" ? await stdin() : value;
	}
	if (
		verb === "create" &&
		(args.title === undefined || args.text === undefined)
	)
		throw new Error(`--title and --text are both needed\n${CONCEPT_USAGE}`);
	if (verb === "update" && args.title === undefined && args.text === undefined)
		throw new Error(`--title or --text is needed\n${CONCEPT_USAGE}`);
	return { op: `concept.${verb}`, args };
}

/** Sends one ticket op over the control socket and returns its result. */
export function ticketCall(
	socketPath: string,
	token: string,
	op: string,
	args: Record<string, unknown>,
): Promise<unknown> {
	return controlCall(socketPath, { t: "ticket", token, op, args });
}

/** Sends one worker op over the control socket and returns its result. */
export function workerCall(
	socketPath: string,
	token: string,
	op: WorkerOp,
	args: Record<string, unknown>,
): Promise<unknown> {
	return controlCall(socketPath, { t: "worker", token, op, args });
}

function controlCall(socketPath: string, m: ControlIn): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const sock = createConnection(socketPath);
		let buf = "";
		let done = false;
		sock.setEncoding("utf8");
		sock.on("connect", () => {
			sock.write(`${JSON.stringify(m)}\n`);
		});
		sock.on("error", (e) => {
			done = true;
			reject(new Error(`cannot reach runner at ${socketPath}: ${e.message}`));
		});
		sock.on("data", (c: string) => {
			buf += c;
		});
		sock.on("close", () => {
			if (done) return;
			const line = buf.split("\n")[0];
			let m: ControlOut;
			try {
				m = JSON.parse(line);
			} catch {
				return reject(new Error("runner closed without a reply"));
			}
			if (m.t !== "worker.result") return reject(new Error("unexpected reply"));
			if (m.ok) resolve(m.result);
			else reject(new Error(m.error ?? "failed"));
		});
	});
}

export async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const c of process.stdin) chunks.push(c as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}
