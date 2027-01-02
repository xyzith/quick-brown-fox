import {
	type ConflictAuthorization,
	isConflictAuthorization,
} from "./authorization.ts";
import { isRetentionDays, RETENTION_MAX_DAYS } from "./capacity.ts";
import type { ConceptAt, ConceptRef } from "./concepts.ts";
import { type DeviceList, isDeviceList } from "./device-list.ts";
import type { ErrorStop } from "./error-stop.ts";
import {
	IMAGE_MAX_COUNT,
	type ImageAttachment,
	imageProblem,
	type MotionImage,
} from "./images.ts";
import { isRepoConfig, type RepoConfig } from "./repo-config.ts";
import { isRunnerId, type RunnerId } from "./runner-id.ts";
import { isCount } from "./usage.ts";
/**
 * Signed message types. Commands go browser → runner (signed by a paired
 * device key); runner messages go runner → browser (signed by the runner key).
 * The hub relays both without reading them.
 */

/** An agent id (FOX-177): `claude` for the one a runner had before, else `claude-<hex>`. */
export const isAgentId = (v: unknown): v is string =>
	typeof v === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(v);

/** The kinds of agent: which CLI runs its sessions (FOX-177; Grok since FOX-175). */
export const AGENT_KINDS = ["claude", "grok"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];
export const isAgentKind = (v: unknown): v is AgentKind =>
	AGENT_KINDS.some((k) => k === v);

/** Kinds of agent whose CLI can draw pictures (FOX-217): only they have the Draw switch. */
export const DRAW_KINDS: readonly AgentKind[] = ["grok"];

/** Longest account label of an agent (FOX-175). */
export const AGENT_LABEL_MAX = 60;

export interface PairRequest {
	/** Device public key (raw P-256, base64url). The envelope must be signed by it. */
	pub: string;
	/** Label shown on the runner while pairing, e.g. "phone". */
	name: string;
	/** The newest shared list this browser verified; the runner starts from it. */
	list?: DeviceList;
}
/** A concept's or followup's title (≤200) with what goes in front of it. */
const MAX_SESSION_TITLE = 300;
export interface SessionCreate {
	/** Absolute working directory on the runner. */
	cwd: string;
	/** First user message. */
	prompt: string;
	/**
	 * What the session is called, when the page wrote `prompt` itself
	 * (FOX-234); absent = the start of `prompt`. Not with `ticket`, whose
	 * session the runner names after the ticket.
	 */
	title?: string;
	/**
	 * Run in a new git worktree of `cwd`'s repo, on branch `fox/<id8>` from
	 * `base` (default: the branch checked out there).
	 */
	worktree?: { base?: string };
	/**
	 * Start a manager for the project at `cwd`: it plans and drives worker
	 * sessions through `fox-runner worker`, and cannot edit files itself.
	 * Not with `worktree`.
	 */
	manager?: boolean;
	/**
	 * Start a planner for the project at `cwd`: it talks a feature through
	 * with the owner and records a ticket draft (`fox-runner ticket
	 * draft`), and cannot edit files or start work. Not with `manager`,
	 * `worktree` or `ticket`.
	 */
	planner?: boolean;
	/**
	 * The concept a planner was started from: its drafts link to it (FOX-215),
	 * and it may change that one (FOX-235).
	 */
	planConcept?: ConceptAt;
	/**
	 * FOX-131: a session that helps the owner write the deploy script of the
	 * listed repo at `cwd`: it reads the repo, cannot edit files, and hands
	 * its script in as a proposal (`fox-runner repo deploy propose`). Not
	 * with `manager`, `planner`, `worktree` or `ticket`.
	 */
	deployScript?: boolean;
	/**
	 * FOX-362: a session that sorts out the followups of the listed repo at
	 * `cwd` (grade, merge, mark fixed) and changes no code. No other role.
	 */
	triage?: boolean;
	/**
	 * A question about a report (shared/src/reports.ts), in an empty folder
	 * (`cwd` is not used) with only web lookup and AskUserQuestion. No other role.
	 */
	report?: boolean;
	/**
	 * FOX-138: a discussion of this concept, or of an idea that has none yet.
	 * It runs in no repo (`cwd` is not used), cannot edit files, and can
	 * record only that one concept (`fox-runner concept`). Not with
	 * `manager`, `planner`, `deployScript`, `worktree` or `ticket`.
	 */
	concept?: ConceptRef;
	/**
	 * The runner this new session is for (FOX-44), signed so a hub
	 * cannot start the same command on both runners. A runner refuses a
	 * create naming another; one naming none is taken by whichever runner
	 * the hub's order sent it to (FOX-59).
	 */
	runner?: RunnerId;
	/**
	 * The agent of that runner to run it with (FOX-177); absent = the
	 * runner's first. A ticket that ran there keeps its own agent (FOX-178).
	 */
	agent?: string;
	/**
	 * Work on this ticket (manager only). The runner fetches it from the hub,
	 * puts its spec in front of `prompt`, and marks it running.
	 */
	ticket?: number;
	/**
	 * FOX-95: images of the first message, written after `prompt` like
	 * session.send's (`prompt` stays required). The runner checks them with
	 * sendProblem. Not with `ticket`.
	 */
	images?: ImageAttachment[];
}
/**
 * End the session's claude (refused mid-turn) and remove its worktree if
 * nothing would be lost. The transcript stays.
 */
export interface SessionClose {
	sessionId: string;
	/**
	 * Planners only: interrupt a turn in flight (or a waiting question) and
	 * then close, instead of refusing mid-turn; the ack only says it was
	 * taken (the runner keeps at it, across restarts).
	 */
	interrupt?: boolean;
}
/**
 * 封存 (FOX-16): hide an ended session from the list, a manager with
 * its workers. Each is closed first (session.close's worktree rule: one
 * with changes stays); the transcript stays, and `restore` shows it again.
 * Refused, with nothing marked, while any of them has a claude attached.
 */
export interface SessionArchive {
	sessionId: string;
	restore?: boolean;
}
/**
 * Mark or unmark a top-level session (FOX-283): the list keeps marked ones on
 * top whatever its filters, and the archive cleanup leaves them. Nothing else
 * about the session changes. Refused for a worker, which follows its manager.
 */
export interface SessionMark {
	sessionId: string;
	marked: boolean;
}
/** ack.result of session.archive: what each close did (workers first). */
export interface SessionArchived {
	items: (SessionClosed & { title: string })[];
}
/** ack.result of session.close */
export interface SessionClosed {
	sessionId: string;
	/** Absent for a session without a worktree. */
	worktree?: { removed: boolean; reason?: string };
}
/**
 * What closing would affect. With a sessionId: that session and its workers.
 * Without: every session with a claude attached or a worktree still on disk.
 */
export interface SessionInspectRequest {
	sessionId?: string;
}
export interface InspectItem {
	sessionId: string;
	title: string;
	state: "busy" | "idle" | "waiting" | "exited";
	manager?: boolean;
	planner?: boolean;
	parent?: string;
	worktree?: {
		branch: string;
		base: string;
		removed: boolean;
		/** `git status --porcelain` lines, at most 20. */
		dirty: string[];
		/** Commits on the branch not in base. */
		ahead: number;
		/** The worktree dir is gone. */
		missing?: boolean;
	};
}
/** ack.result of session.inspect, workers before their manager (close order). */
export interface SessionInspect {
	items: InspectItem[];
}
export interface WorktreeInfo {
	branch: string;
	base: string;
	path: string;
	removed: boolean;
}
export interface SessionSend {
	sessionId: string;
	text: string;
	/**
	 * Written as the stdin line's `uuid`; claude names it in its
	 * command_lifecycle lines and replay, and session.withdraw takes it back.
	 */
	uuid?: string;
	/**
	 * FOX-15: written after the text as image blocks; `text` may then be
	 * empty. The runner checks them (imageProblem) and refuses a slash command
	 * with images (claude does not expand `/x` when content is an array).
	 */
	images?: ImageAttachment[];
}
/**
 * FOX-145: let a plain, idle session record ticket drafts. The runner marks
 * it in the session's meta, starts its claude again with a token and the
 * drafting rules, and sends it ALLOW_TICKETS_TEXT. There is no undo.
 */
export interface SessionAllowTickets {
	sessionId: string;
}
/** Stop the turn in flight (also while claude waits on a question). */
export interface SessionInterrupt {
	sessionId: string;
}
/**
 * Take back a message sent with `uuid` that claude has not read yet
 * (control_request cancel_async_message).
 */
export interface SessionWithdraw {
	sessionId: string;
	uuid: string;
}
/** ack.result of session.withdraw: false = claude already read it (or no answer in time). */
export interface SessionWithdrawn {
	sessionId: string;
	withdrawn: boolean;
}
/**
 * Read a page of the session's stream-json lines: from `fromSeq` on (default
 * 0), or with `before` the last ones below that seq ("end": the newest).
 */
export type SessionHistoryRequest = { sessionId: string } & (
	| { fromSeq?: number; before?: undefined }
	| { before: number | "end"; fromSeq?: undefined }
);

/**
 * Answer to a can_use_tool request claude sent on stdout (it shows up as a
 * session.event with type "control_request"). For AskUserQuestion, `answers`
 * maps each question text to the chosen label(s), comma-joined when
 * multiSelect, or free text. `deny` tells claude the user declined.
 */
export interface SessionAnswer {
	sessionId: string;
	/** control_request.request_id */
	requestId: string;
	decision: "allow" | "deny";
	answers?: Record<string, string>;
	/** Shown to claude on deny. */
	message?: string;
}

/** ack.result of session.list */
export interface SessionInfo {
	sessionId: string;
	/** The runner it is on: filled in by the page from whom it asked (FOX-44), never by a runner. */
	runner?: RunnerId;
	cwd: string;
	/**
	 * The repo it works on: a worktree's main repo, a manager's or planner's
	 * project dir, "" for a concept discussion (in no repo, FOX-138), else cwd
	 * (the list's repo filter).
	 */
	repo: string;
	createdAt: string;
	/** Last write to its transcript (else createdAt), ISO. */
	lastActivity: string;
	/** 封存ed, and nothing happened in it since (see SessionArchive). */
	archived?: boolean;
	/** With `archived`, on a worker: archived on its own, not with its manager. */
	archivedAlone?: boolean;
	/** Marked by the owner (see SessionMark); never on a worker. */
	marked?: boolean;
	/** The one it was created with (FOX-234), else its first prompt, shortened. */
	title: string;
	/** A claude process is attached right now. */
	running: boolean;
	/** claude is blocked on a question for the user (see SessionAnswer). */
	waiting: boolean;
	/** A turn is in flight (sent, no result yet). */
	busy: boolean;
	/** When the last turn ended (its `result` arrived), ISO; kept across runner restarts. */
	doneAt?: string;
	/** Its last turn was stopped by an error and nothing goes on by itself (FOX-357). */
	stopped?: ErrorStop;
	/** request_id of the newest can_use_tool request claude waits on. */
	askId?: string;
	/** Every pending can_use_tool request_id, oldest first (with askId). */
	asks?: string[];
	/** The worktree setup script runs; claude starts after it. */
	setup?: boolean;
	worktree?: WorktreeInfo;
	/** This is a manager session. */
	manager?: boolean;
	/** This is a planner session (drafts tickets, does no work). */
	planner?: boolean;
	/** The manager that started this worker. */
	parent?: string;
	/** The ticket this is the session of (not a manager's worker). */
	ticket?: number;
	/**
	 * FOX-145: a plain session (no other role) may be allowed to draft
	 * tickets ("available"), or was ("granted"); absent for other kinds.
	 */
	ticketAccess?: "available" | "granted";
	/** What claude is doing in the turn in flight (none while it waits on a question). */
	activity?: SessionActivity;
	/** Background tasks claude still runs (only when > 0). */
	backgroundTasks?: number;
}
/**
 * What claude does right now, from its stdout: thinking, running a tool
 * (the first one still out, and how many are), or writing its reply.
 * A stretch lasts while the kind stays the same. `elapsedMs` is how long this stretch has lasted by the runner's clock
 * when the list was made; the page counts on from there with its own.
 */
export interface SessionActivity {
	kind: "thinking" | "tool" | "replying";
	tool?: string;
	tools?: number;
	/** Names the stretch (unique on the runner): a new number restarts the page's count. */
	stretch: number;
	elapsedMs: number;
	/** The newest output line; none before the first. */
	quiet?: SessionQuiet;
}
/**
 * How long ago claude wrote its newest stdout line of any kind (FOX-219):
 * `ms` by the runner's clock when the list was made, `seq` the line's number,
 * so a page that has seen a newer line knows this is out of date.
 */
export interface SessionQuiet {
	seq: number;
	ms: number;
}
/**
 * Slash commands claude offers in this session's cwd (for completion).
 * The runner asks a short-lived claude (initialize only, no turn) and
 * caches the answer per cwd.
 */
export interface SessionCommandsRequest {
	sessionId: string;
}
export interface SlashCommand {
	name: string;
	description: string;
	argumentHint: string;
}
/** ack.result of session.commands */
export interface SessionCommands {
	commands: SlashCommand[];
}

/** A message for claude that starts with `/` (after leading space) is a slash command. */
export function isSlashCommand(text: string): boolean {
	return text.trimStart().startsWith("/");
}
/**
 * What to write to claude for a typed message: claude expands a slash
 * command only when `/` is the very first character, so leading space goes.
 */
export function outgoingText(text: string): string {
	return isSlashCommand(text) ? text.trimStart() : text;
}

export const SLASH_WITH_IMAGES =
	"A slash command cannot carry images: claude does not expand a /command sent with images. Remove the images, or do not start with /";
/**
 * Why a message with these images cannot go to claude (FOX-15): the
 * page asks before it sends, the runner again before it writes.
 */
export function sendProblem(
	text: string,
	images: ImageAttachment[] = [],
): string | undefined {
	return slashWithImages(text, images)
		? SLASH_WITH_IMAGES
		: imageProblem(images);
}
/** A slash command with images: claude would not expand it. */
export function slashWithImages(text: string, images: ImageAttachment[] = []) {
	return images.length > 0 && isSlashCommand(text);
}

/** ack.result of session.history */
export interface SessionHistory {
	sessionId: string;
	events: { seq: number; event: unknown }[];
	/** First seq not included; ask again from here when `more`. */
	nextSeq: number;
	/** There are lines past this page: newer ones, or for `before` older ones. */
	more: boolean;
	/** Only for `before: "end"`: what the lines older than the page leave open. */
	open?: {
		/** A turn runs now. */
		busy: boolean;
		/** The lines asking what claude still waits on, oldest first. */
		asks: { seq: number; event: unknown }[];
	};
}

/** Turn the runner's auto-start on or off (persisted on the runner). */
export interface AutoStartSet {
	on: boolean;
}

/**
 * How many days this runner keeps an archived session (FOX-108): a
 * top-level session archived longer ago is deleted with its workers. 0 =
 * never; persisted in the runner's settings.json.
 */
export interface RetentionSet {
	days: number;
}

/**
 * 「Create empty repo」 (FOX-182): the runner makes a new repo from the
 * owner's signed settings (`config`, checked against its own paired
 * devices): at their path under its repo root, git init, one commit of a
 * README.md naming it on main, remote fox-sync = their url, pushed there.
 * Refused when the url already has commits or the path exists; a failure
 * leaves nothing behind. The page lists the repo at the hub only after.
 */
export interface RepoInit {
	config: RepoConfig;
}

/**
 * A listed repo's background knowledge (FOX-305), read from the base branch
 * on fox-sync: which .md files are under lore/ (`RepoLoreFiles`).
 */
export interface RepoLore {
	repo: string;
}
export interface RepoLoreFiles {
	/** Full paths (`lore/…`), sorted; empty when the repo has no lore/. */
	files: string[];
}
/**
 * One file of it, or of the repo's gallery: `openLore` in
 * `runner/src/lore.ts` says which; the runner refuses anything else.
 */
export interface RepoRead {
	repo: string;
	path: string;
	/** Read from this commit (`RepoGallery.commit`) instead of the branch as it is now. */
	commit?: string;
	/** Answer with this piece (from 0) of the file's JSON, a `RepoFilePart`: for what is too big for one answer. */
	part?: number;
}
/** `picture`: the path of the reference picture that goes with a character's .md. */
export type RepoFile =
	| { text: string; picture?: string }
	| { image: ImageAttachment }
	| MotionImage;
export interface RepoFilePart {
	piece: string;
	pieces: number;
}

/** What a listed repo's page shows of its documents, characters and art (FOX-354). */
export interface RepoGalleryRead {
	repo: string;
}
export interface RepoGallery {
	/** The base branch's commit it was read from. */
	commit: string;
	/** Everyone under lore/characters/ or art/characters/, by id. */
	characters: GalleryCharacter[];
	/** The items of art/gallery.json, in its order. */
	items: GalleryItem[];
	/** The docs of art/gallery.json in its order, then the other .md files under lore/. */
	docs: GalleryDoc[];
	/** What is wrong with art/gallery.json; the entries named are left out. */
	problems: string[];
}
export interface GalleryDoc {
	title: string;
	/** Of a .md file anywhere in the repo. */
	path: string;
	group?: string;
}
/** Its files are paths, there only when the repo has them. */
export interface GalleryCharacter {
	/** Its folder's or file's name. */
	id: string;
	name: string;
	lore?: string;
	setting?: string;
	picture?: string;
}
export interface GalleryItem {
	title: string;
	path: string;
	/** A `GalleryCharacter`'s id. */
	character?: string;
	/** The picture is a sheet, its frames in one row: each one's width in pixels and time, or a time each. */
	frame?: { width: number; ms: number | number[] };
	/** The keyword whose card shows it. */
	keyword?: string;
}

/**
 * 驗收: merge the ticket's handed-in branch into its repo's base on the runner,
 * run the repo's deploy script (its signed hub settings, FOX-128), then mark it done. The ack only says it
 * began; the outcome is written on the ticket.
 */
export interface TicketAccept {
	ticket: number;
	/**
	 * Signed with this press (FOX-35): if this 驗收 hits a merge
	 * conflict, the runner sends the ticket back to its session with it.
	 * Old pages send none: a conflict then waits for 退回重做.
	 */
	conflictAuth?: ConflictAuthorization;
}

/**
 * The runner's claude login from the page (FOX-105): `start` runs
 * `claude auth login` and answers {url} (the page shows it; signed, so a
 * hub cannot swap it), `code` hands the owner's code to it and answers once
 * the login succeeded (refused with claude's reason otherwise), `cancel`
 * ends it. A Grok agent's `start` (FOX-175) answers {url, code}: the owner
 * confirms that code on the page of the URL, and nothing is typed back here.
 */
export type RunnerLogin = (
	| { action: "start" }
	| { action: "code"; code: string }
	| { action: "cancel" }
) & {
	/** Whose login (FOX-177); absent = the runner's first agent. */
	agent?: string;
};

/** Add an agent to the runner (FOX-177); ack.result `{agent}` (its id). */
export interface AgentAdd {
	kind: AgentKind;
}
/**
 * Delete an agent and its login data (FOX-177); refused while a session
 * of it is not archived.
 */
export interface AgentDelete {
	agent: string;
}

/**
 * The account an agent counts as when its login names none (FOX-175):
 * agents with the same label share a quota gate. "" = no label.
 */
export interface AgentLabel {
	agent: string;
	label: string;
}

export interface CommandBodies {
	"pair.request": PairRequest;
	/** Drops the sender's own request still waiting for its code. */
	"pair.cancel": Record<string, never>;
	"session.create": SessionCreate;
	"session.send": SessionSend;
	"session.interrupt": SessionInterrupt;
	"session.allowTickets": SessionAllowTickets;
	"session.withdraw": SessionWithdraw;
	"session.list": Record<string, never>;
	"session.history": SessionHistoryRequest;
	"session.answer": SessionAnswer;
	"session.close": SessionClose;
	"session.inspect": SessionInspectRequest;
	"session.archive": SessionArchive;
	"session.mark": SessionMark;
	"session.commands": SessionCommandsRequest;
	/** This runner's devices (a read); one with no shared list yet starts from `list`. */
	"runner.devices": { list?: DeviceList };
	"runner.autostart": AutoStartSet;
	/**
	 * Prepare for its machine's shutdown (FOX-262): no new work, and ticket
	 * sessions mid-turn are asked to stop. `runner.autostart {on: true}` ends it.
	 */
	"runner.shutdown": Record<string, never>;
	/**
	 * Pause for the update to the hub's version (FOX-416): no new work, and
	 * ticket sessions stop at their step; once idle it updates, restarts and
	 * goes on by itself. `runner.autostart {on: true}` before that ends it.
	 */
	"runner.update": Record<string, never>;
	"runner.login": RunnerLogin;
	"runner.retention": RetentionSet;
	"repo.init": RepoInit;
	"repo.lore": RepoLore;
	"repo.read": RepoRead;
	"repo.gallery": RepoGalleryRead;
	"agent.add": AgentAdd;
	"agent.delete": AgentDelete;
	"agent.label": AgentLabel;
	"ticket.accept": TicketAccept;
}
export type CommandType = keyof CommandBodies;
/** Sent before the device is paired, so never answered with an ack. */
export type PairingCommand = "pair.request" | "pair.cancel";

export interface RunnerBodies {
	"pair.ok": { device: string; runnerPub: string };
	"pair.error": { reason: string };
	/** Reply to one command, addressed to the browser that sent it. */
	ack: { re: string; ok: boolean; error?: string; result?: unknown };
	/** One line of claude's stream-json output. `seq` counts lines per session. */
	"session.event": { sessionId: string; seq: number; event: unknown };
	"session.exit": {
		sessionId: string;
		code: number | null;
		signal: string | null;
	};
	/** What session.list says about this session now that it changed; null once it is deleted. */
	"session.state": { sessionId: string; session: SessionInfo | null };
}
export type RunnerType = keyof RunnerBodies;

/** Longest text of one message to a session. */
export const MAX_TEXT = 100_000;

/** A command's images: shape only; what they hold is imageProblem's. */
function imagesOf(
	v: unknown,
	type: "session.send" | "session.create",
): ImageAttachment[] | string {
	if (v === undefined) return [];
	if (!Array.isArray(v) || v.length > IMAGE_MAX_COUNT)
		return `${type} images must be a list of at most ${IMAGE_MAX_COUNT}`;
	const out: ImageAttachment[] = [];
	for (const i of v) {
		if (
			typeof i !== "object" ||
			i === null ||
			typeof i.mediaType !== "string" ||
			typeof i.data !== "string"
		)
			return `${type} images need {mediaType, data}`;
		out.push({ mediaType: i.mediaType, data: i.data });
	}
	return out;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Session ids are lower-case UUIDs; the runner turns them into paths. */
export function isSessionId(v: unknown): v is string {
	return typeof v === "string" && UUID.test(v);
}

type Parsed<T> = { ok: true; body: T } | { ok: false; error: string };

function str(
	o: Record<string, unknown>,
	k: string,
	max: number,
): string | undefined {
	const v = o[k];
	return typeof v === "string" && v.length > 0 && v.length <= max
		? v
		: undefined;
}

const parsers: {
	[K in CommandType]: (o: Record<string, unknown>) => CommandBodies[K] | string;
} = {
	"pair.request": (o) => {
		const pub = str(o, "pub", 200);
		const name = str(o, "name", 64);
		if (!pub || !name) return "pair.request needs pub and name (≤64)";
		if (o.list === undefined) return { pub, name };
		return isDeviceList(o.list)
			? { pub, name, list: o.list }
			: "pair.request: malformed device list";
	},
	"pair.cancel": () => ({}),
	"runner.devices": (o) => {
		if (o.list === undefined) return {};
		return isDeviceList(o.list)
			? { list: o.list }
			: "runner.devices: malformed device list";
	},
	"session.create": (o) => {
		const cwd = str(o, "cwd", 4096);
		const prompt = str(o, "prompt", MAX_TEXT);
		// Absolute, or relative to the runner's home (a repo list path, FOX-59).
		if (!cwd || cwd.split("/").includes(".."))
			return "session.create needs a cwd (absolute, or under the runner's home)";
		if (!prompt) return "session.create needs a prompt";
		const body: SessionCreate = { cwd, prompt };
		if (o.title !== undefined) {
			if (o.ticket !== undefined) return "a ticket start takes no title";
			const title = str(o, "title", MAX_SESSION_TITLE);
			if (!title) return `title must be text (≤${MAX_SESSION_TITLE})`;
			body.title = title;
		}
		const images = imagesOf(o.images, "session.create");
		if (typeof images === "string") return images;
		if (images.length > 0) {
			if (o.ticket !== undefined) return "a ticket start takes no images";
			body.images = images;
		}
		if (o.manager !== undefined && typeof o.manager !== "boolean")
			return "manager must be a boolean";
		if (o.manager) {
			if (o.worktree !== undefined)
				return "a manager does not run in a worktree";
			body.manager = true;
		}
		if (o.planner !== undefined && typeof o.planner !== "boolean")
			return "planner must be a boolean";
		if (o.planner) {
			if (o.manager) return "a planner is not a manager";
			if (o.worktree !== undefined)
				return "a planner does not run in a worktree";
			if (o.ticket !== undefined)
				return "a planner drafts tickets; it does not work on one";
			body.planner = true;
		}
		if (o.planConcept !== undefined) {
			if (!o.planner) return "only a planner has a planConcept";
			const at = conceptAt(o.planConcept);
			if (!at) return "planConcept needs an id and a rev";
			body.planConcept = at;
		}
		if (o.deployScript !== undefined && typeof o.deployScript !== "boolean")
			return "deployScript must be a boolean";
		if (o.deployScript) {
			if (o.manager || o.planner || o.worktree !== undefined)
				return "a deploy script session is not a manager or a planner and has no worktree";
			if (o.ticket !== undefined)
				return "a deploy script session does not work on a ticket";
			body.deployScript = true;
		}
		if (o.triage !== undefined && typeof o.triage !== "boolean")
			return "triage must be a boolean";
		if (o.triage) {
			if (
				o.manager ||
				o.planner ||
				o.deployScript ||
				o.worktree !== undefined ||
				o.ticket !== undefined
			)
				return "a triage session is no other kind of session and has no worktree or ticket";
			body.triage = true;
		}
		if (o.report !== undefined && typeof o.report !== "boolean")
			return "report must be a boolean";
		if (o.report) {
			if (
				o.manager ||
				o.planner ||
				o.deployScript ||
				o.triage ||
				o.worktree !== undefined ||
				o.ticket !== undefined
			)
				return "a report chat is no other kind of session and has no worktree or ticket";
			body.report = true;
		}
		if (o.concept !== undefined) {
			if (
				o.manager ||
				o.planner ||
				o.deployScript ||
				o.triage ||
				o.report ||
				o.worktree !== undefined ||
				o.ticket !== undefined
			)
				return "a concept discussion is no other kind of session and has no worktree or ticket";
			const c = o.concept as Record<string, unknown> | null;
			if (typeof c !== "object" || c === null || Array.isArray(c))
				return "concept must be an object";
			if (c.id === undefined && c.rev === undefined) body.concept = {};
			else {
				const at = conceptAt(c);
				if (!at) return "concept needs an id and a rev";
				body.concept = at;
			}
		}
		if (o.ticket !== undefined) {
			if (!Number.isSafeInteger(o.ticket) || (o.ticket as number) <= 0)
				return "ticket must be a ticket id";
			// The runner decides how a ticket runs (one session in its own
			// worktree); manager / worktree from older pages are ignored there.
			body.ticket = o.ticket as number;
		}
		if (o.runner !== undefined) {
			if (!isRunnerId(o.runner)) return "runner must be a runner id";
			body.runner = o.runner;
		}
		if (o.agent !== undefined) {
			if (!isAgentId(o.agent)) return "agent must be an agent id";
			body.agent = o.agent;
		}
		const wt = o.worktree;
		if (wt !== undefined) {
			if (typeof wt !== "object" || wt === null || Array.isArray(wt))
				return "worktree must be an object";
			const w = wt as Record<string, unknown>;
			if (w.base === undefined || w.base === "") body.worktree = {};
			else {
				const base = str(w, "base", 200);
				if (!base || base.startsWith("-"))
					return "worktree.base must be a ref name";
				body.worktree = { base };
			}
		}
		return body;
	},
	"session.inspect": (o) => {
		if (o.sessionId === undefined) return {};
		return isSessionId(o.sessionId)
			? { sessionId: o.sessionId }
			: "session.inspect sessionId must be a UUID";
	},
	"session.archive": (o) =>
		isSessionId(o.sessionId)
			? {
					sessionId: o.sessionId,
					...(o.restore === true && { restore: true }),
				}
			: "session.archive needs a sessionId (UUID)",
	"session.mark": (o) =>
		isSessionId(o.sessionId) && typeof o.marked === "boolean"
			? { sessionId: o.sessionId, marked: o.marked }
			: "session.mark needs a sessionId (UUID) and marked (boolean)",
	"session.close": (o) =>
		isSessionId(o.sessionId)
			? {
					sessionId: o.sessionId,
					...(o.interrupt === true && { interrupt: true }),
				}
			: "session.close needs a sessionId (UUID)",
	"session.send": (o) => {
		const images = imagesOf(o.images, "session.send");
		if (typeof images === "string") return images;
		const text = images.length && o.text === "" ? "" : str(o, "text", MAX_TEXT);
		if (!isSessionId(o.sessionId) || text === undefined)
			return "session.send needs a sessionId (UUID) and text or images";
		if (o.uuid !== undefined && !isSessionId(o.uuid))
			return "session.send uuid must be a UUID";
		return {
			sessionId: o.sessionId,
			text,
			...(o.uuid !== undefined && { uuid: o.uuid as string }),
			...(images.length > 0 && { images }),
		};
	},
	"session.interrupt": (o) =>
		isSessionId(o.sessionId)
			? { sessionId: o.sessionId }
			: "session.interrupt needs a sessionId (UUID)",
	"session.allowTickets": (o) =>
		isSessionId(o.sessionId)
			? { sessionId: o.sessionId }
			: "session.allowTickets needs a sessionId (UUID)",
	"session.withdraw": (o) =>
		isSessionId(o.sessionId) && isSessionId(o.uuid)
			? { sessionId: o.sessionId, uuid: o.uuid }
			: "session.withdraw needs a sessionId and a uuid (UUIDs)",
	"session.list": () => ({}),
	"session.commands": (o) =>
		isSessionId(o.sessionId)
			? { sessionId: o.sessionId }
			: "session.commands needs a sessionId (UUID)",
	"ticket.accept": (o) => {
		if (!Number.isSafeInteger(o.ticket) || (o.ticket as number) <= 0)
			return "ticket.accept needs a ticket id";
		const ticket = o.ticket as number;
		const g = o.conflictAuth;
		if (g === undefined) return { ticket };
		if (!isConflictAuthorization(g))
			return "ticket.accept: conflictAuth is not a conflict grant";
		if (g.body.ticket !== ticket)
			return "ticket.accept: the conflict grant is for another ticket";
		return { ticket, conflictAuth: g };
	},
	"runner.login": (o) => {
		if (o.agent !== undefined && !isAgentId(o.agent))
			return "runner.login agent must be an agent id";
		const agent = o.agent === undefined ? {} : { agent: o.agent as string };
		if (o.action === "start" || o.action === "cancel")
			return { action: o.action, ...agent };
		const code = str(o, "code", 2000);
		if (o.action === "code" && code) return { action: "code", code, ...agent };
		return "runner.login needs action start, cancel, or code with a code";
	},
	"agent.add": (o) =>
		isAgentKind(o.kind)
			? { kind: o.kind }
			: `agent.add needs kind ${AGENT_KINDS.join(" or ")}`,
	"agent.delete": (o) =>
		isAgentId(o.agent) ? { agent: o.agent } : "agent.delete needs an agent id",
	"agent.label": (o) =>
		isAgentId(o.agent) &&
		typeof o.label === "string" &&
		o.label.trim().length <= AGENT_LABEL_MAX
			? { agent: o.agent, label: o.label.trim() }
			: `agent.label needs an agent id and a label (at most ${AGENT_LABEL_MAX} characters)`,
	"runner.autostart": (o) =>
		typeof o.on === "boolean"
			? { on: o.on }
			: "runner.autostart needs on (boolean)",
	"runner.shutdown": () => ({}),
	"runner.update": () => ({}),
	"runner.retention": (o) =>
		isRetentionDays(o.days)
			? { days: o.days }
			: `runner.retention needs days (a whole number from 0 to ${RETENTION_MAX_DAYS})`,
	"repo.init": (o) =>
		isRepoConfig(o.config)
			? { config: o.config }
			: "repo.init needs config (signed repo settings)",
	"repo.lore": (o) => {
		const repo = str(o, "repo", 200);
		return repo ? { repo } : "repo.lore needs repo";
	},
	"repo.read": (o) => {
		const repo = str(o, "repo", 200);
		const path = str(o, "path", 1000);
		if (!repo || !path) return "repo.read needs repo and path";
		const { commit, part } = o;
		if (
			commit !== undefined &&
			!(typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit))
		)
			return "repo.read: commit must be a full commit id";
		if (part !== undefined && !isCount(part))
			return "repo.read: part must be a whole number from 0";
		return {
			repo,
			path,
			...(commit === undefined ? {} : { commit }),
			...(part === undefined ? {} : { part }),
		};
	},
	"repo.gallery": (o) => {
		const repo = str(o, "repo", 200);
		return repo ? { repo } : "repo.gallery needs repo";
	},
	"session.history": (o) => {
		const { sessionId, before } = o;
		const fromSeq = o.fromSeq ?? 0;
		if (!isSessionId(sessionId))
			return "session.history needs a sessionId (UUID)";
		if (before !== undefined) {
			if (o.fromSeq !== undefined)
				return "session.history takes fromSeq or before, not both";
			if (before !== "end" && !isCount(before))
				return 'session.history before must be a non-negative integer or "end"';
			return { sessionId, before };
		}
		if (!isCount(fromSeq))
			return "session.history fromSeq must be a non-negative integer";
		return { sessionId, fromSeq };
	},
	"session.answer": (o) => {
		const requestId = str(o, "requestId", 100);
		if (!isSessionId(o.sessionId) || !requestId)
			return "session.answer needs a sessionId (UUID) and requestId";
		if (o.decision !== "allow" && o.decision !== "deny")
			return "session.answer decision must be allow or deny";
		const answers = answersOf(o.answers);
		if (typeof answers === "string") return answers;
		const body: SessionAnswer = {
			sessionId: o.sessionId,
			requestId,
			decision: o.decision,
		};
		if (answers) body.answers = answers;
		const message = str(o, "message", 2000);
		if (message) body.message = message;
		return body;
	},
};

const MAX_ANSWERS = 20;

function answersOf(v: unknown): Record<string, string> | undefined | string {
	if (v === undefined) return undefined;
	if (typeof v !== "object" || v === null || Array.isArray(v))
		return "answers must be an object";
	const entries = Object.entries(v);
	if (entries.length > MAX_ANSWERS) return "too many answers";
	for (const [k, a] of entries)
		if (k.length > 2000 || typeof a !== "string" || a.length > 10_000)
			return "answers must map question text to a string";
	return Object.fromEntries(entries) as Record<string, string>;
}

export function isCommandType(t: string): t is CommandType {
	return Object.hasOwn(parsers, t);
}

/** Validates a command body and keeps only known fields. */
export function parseCommandBody<K extends CommandType>(
	type: K,
	body: unknown,
): Parsed<CommandBodies[K]>;
export function parseCommandBody(
	type: string,
	body: unknown,
): Parsed<CommandBodies[CommandType]>;
export function parseCommandBody(type: string, body: unknown): Parsed<unknown> {
	if (!isCommandType(type))
		return { ok: false, error: `unknown command ${type}` };
	if (typeof body !== "object" || body === null || Array.isArray(body))
		return { ok: false, error: "body must be an object" };
	const r = parsers[type](body as Record<string, unknown>);
	return typeof r === "string"
		? { ok: false, error: r }
		: { ok: true, body: r };
}

function conceptAt(v: unknown): ConceptAt | undefined {
	const { id, rev } = (v ?? {}) as Partial<ConceptAt>;
	return Number.isSafeInteger(id) && Number.isSafeInteger(rev)
		? { id: id as number, rev: rev as number }
		: undefined;
}
