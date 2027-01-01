import { constants, existsSync } from "node:fs";
import { copyFile, mkdir, realpath } from "node:fs/promises";
import type { Socket } from "node:net";
import { dirname, relative, resolve, sep } from "node:path";
import {
	artifactMissing,
	type ConceptAt,
	type ConceptRef,
	type ImageAttachment,
	imageProblem,
	isTestKind,
	kindOf,
	MAX_FRAME,
	NOT_CONCEPT_SESSION,
	NOT_DEPLOY_SESSION,
	notCheckedText,
	packImage,
	parseTicketId,
	plannerOf,
	REF_DELETE_OWNER_ONLY,
	type RefSummary,
	rejectedUntil,
	reviewChecked,
	SHOW_EVENTS,
	subjectProblem,
	type Ticket,
	type TicketEvent,
	type TicketKind,
	TRIAGE_OPS,
	ticketRef,
	uncheckedCriteria,
} from "@fox/shared";
import { deliveryHead, pathsIn, worktreeDirty } from "../accept.ts";
import { grokLogin } from "../grok/agent.ts";
import { DrawQuotaError, grokDraw } from "../grok/draw.ts";
import type { Runner } from "../runner.ts";
import { type ImageFiles, shrinkImages } from "../shrink-images.ts";
import { hasSyncRemote, pushHandIn, requireBase } from "../sync.ts";
import { topOf } from "../test-job.ts";
import { runTests } from "../ticket-run.ts";
import { TEST_WAIT_MS } from "./common.ts";
import type { ControlIn, ControlOut } from "./control.ts";

/** Characters of a packed image in one frame: MAX_FRAME less its shell and escaped quotes. */
const IMAGE_PART = MAX_FRAME - 200_000;

/** Ticket ops a session may send (draft ops are checked on their own). */
const SESSION_TICKET_OPS = [
	"show",
	"progress",
	"decision",
	"blocker",
	"followup",
	"manual",
	"artifact",
	"status",
	"test",
	"test.wait",
	"ac",
	"ref",
];

type CliSession = NonNullable<
	Awaited<ReturnType<Runner["sessions"]["sessionByToken"]>>
>;

/** Throws unless `s` may read other tickets and their followups. */
function canRead(s: CliSession) {
	if (!s.planner && !s.drafter && !s.ticket && !s.triage)
		throw new Error(
			"ticket list, ticket show N and ticket followup list are for planner, ticket and triage sessions, and sessions the owner allowed to draft tickets",
		);
}

/** `fox-runner ticket` and `concept`: what a session may ask of the hub. */
export class TicketCli {
	readonly #r: Runner;

	constructor(r: Runner) {
		this.#r = r;
	}

	/**
	 * A planner's `--image N…` (FOX-97): the owner's Nth image in its
	 * conversation (every owner message, from 1), read from its transcript;
	 * [] (none) clears. A number past the last is refused, naming it.
	 */
	async #ownerImages(
		session: string,
		picks: unknown,
	): Promise<ImageAttachment[]> {
		const nums = Array.isArray(picks) ? picks : [picks];
		if (!nums.length) return [];
		const sent = await this.#r.sessions.ownerImages(session);
		const images = nums.map((n) => {
			const img = Number.isSafeInteger(n) ? sent[(n as number) - 1] : undefined;
			if (!img)
				throw new Error(
					`there is no image ${String(n)}: the owner sent ${sent.length} image${sent.length === 1 ? "" : "s"} in this conversation`,
				);
			return img;
		});
		// Before it goes out: over the cap, the frame could outgrow MAX_FRAME
		// and be dropped unanswered instead of refused with the reason.
		const problem = imageProblem(images, "ticket");
		if (problem) throw new Error(problem);
		return images;
	}

	/**
	 * One `fox-runner concept …` call (FOX-138). A discussion, and a planner
	 * started from a concept (FOX-235), write their own concept; those and
	 * every other planner may read them all (FOX-215). The concept and
	 * the version a save is based on come from the session's meta: a save made
	 * by the owner's page since is refused by the hub, not lost. Neither reading
	 * another concept nor a goal's change moves that version: the session has
	 * not seen the text. A ref (FOX-272) has a version of its own, kept the
	 * same way.
	 */
	async #conceptCli(
		s: {
			id: string;
			concept?: ConceptRef;
			planConcept?: ConceptAt;
			refRevs?: Record<string, number>;
		},
		op: string,
		args: Record<string, unknown>,
	): Promise<unknown> {
		const { id, title, when, text, goals, action, goal, ref } = args;
		const { id: sid, concept: own = s.planConcept } = s;
		if (op === "concept.list")
			return this.#r.ticketCall(undefined, sid, op, {});
		const reads =
			op === "concept.show" || (op === "concept.ref" && action === "show");
		if (op === "concept.ref" && action === "delete")
			throw new Error(REF_DELETE_OWNER_ONLY);
		if (reads && id !== undefined && id !== own?.id)
			return this.#r.ticketCall(undefined, sid, op, {
				id,
				action,
				ref,
			});
		if (!own)
			throw new Error(
				reads
					? "name the concept: concept show ID, concept ref show R1 --concept ID"
					: "a planner started from no concept may only read concepts (concept list, concept show ID, concept ref show R1 --concept ID)",
			);
		if (op === "concept.create") {
			if (own.id !== undefined)
				throw new Error(
					`this session already has its concept (${own.id}): use concept update`,
				);
		} else if (
			op !== "concept.show" &&
			op !== "concept.update" &&
			op !== "concept.goal" &&
			op !== "concept.ref"
		)
			throw new Error(`unknown op ${op}`);
		else if (id !== undefined && id !== own.id)
			throw new Error(
				"this session may only change the concept it was opened for; others it can only read (concept show ID)",
			);
		else if (own.id === undefined)
			throw new Error("nothing is recorded yet: use concept create first");
		if (op === "concept.goal")
			return this.#r.ticketCall(undefined, sid, op, {
				id: own.id,
				action,
				goal,
				text,
			});
		if (op === "concept.ref") {
			const rev = s.refRevs?.[String(ref)];
			if (action === "edit" && rev === undefined)
				throw new Error(
					`read it before you change it: concept ref show ${String(ref)}`,
				);
			const r = (await this.#r.ticketCall(undefined, sid, op, {
				id: own.id,
				action,
				ref,
				title,
				when,
				text,
				rev,
			})) as RefSummary;
			await this.#r.sessions.bindRef(sid, r.id, r.rev);
			return r;
		}
		const r = (await this.#r.ticketCall(undefined, sid, op, {
			...(own.id !== undefined && { id: own.id, rev: own.rev }),
			title,
			text,
			goals,
		})) as { id: number; rev: number };
		await this.#r.sessions.bindConcept(sid, { id: r.id, rev: r.rev });
		return r;
	}

	/**
	 * `ticket draw` (FOX-217): the first agent of this runner that the owner
	 * lets draw and that can now draws one picture into the session's art dir.
	 */
	async #draw(
		s: { id: string; ticket?: number; kind?: TicketKind },
		{ prompt, images, out }: Record<string, unknown>,
	) {
		if (!s.ticket || s.kind !== "art")
			throw new Error(
				"only art tickets can use ticket draw: run it from an art ticket's session",
			);
		if (typeof prompt !== "string" || !prompt.trim())
			throw new Error("ticket draw needs a prompt");
		if (typeof out !== "string" || !out)
			throw new Error("ticket draw needs the picture's file name");
		if (!Array.isArray(images) || !images.every((f) => typeof f === "string"))
			throw new Error("the images must be files");
		const files = await Promise.all(
			images.map((f) => this.#r.sessions.readable(s.id, f)),
		);
		const dir = this.#r.sessions.artDir(s.id);
		const file = resolve(dir, out);
		if (!file.startsWith(dir + sep))
			throw new Error(`${out} is not in $FOX_ART_DIR`);
		// Each round is kept: the owner may go back to an earlier picture.
		if (existsSync(file))
			throw new Error(`${out} already exists: give the picture another name`);
		const { agents } = (await this.#r.ticketCall(
			undefined,
			"runner",
			"draw.agents",
			{},
		)) as { agents: string[] };
		const on = agents.flatMap((id) => this.#r.agents.get(id) ?? []);
		if (!on.length)
			throw new Error(
				"cannot draw: no agent of this runner has Draw on (the owner turns it on in the ability table of the Runners tab)",
			);
		const usedUp = (id: string, at?: number) =>
			`the quota of ${id} is used up${at ? ` until ${new Date(at).toLocaleString("sv")}` : ""}`;
		const why: string[] = [];
		for (const a of on) {
			if (!(await grokLogin(a.configDir, a)).loggedIn) {
				why.push(`${a.id} is not logged in`);
				continue;
			}
			// The account's threshold holds tickets back, not drawing (FOX-230).
			const until = rejectedUntil(a.quota.gate());
			if (until !== undefined) {
				why.push(usedUp(a.id, until));
				continue;
			}
			let drawn: string;
			try {
				drawn = await grokDraw(this.#r.agents.grok, a.claude.env ?? {}, {
					prompt,
					images: files,
				});
			} catch (e) {
				if (!(e instanceof DrawQuotaError))
					throw new Error(`${a.id} could not draw: ${(e as Error).message}`);
				const grok = { status: "rejected", resetsAt: e.retryAt };
				this.#r.quotaWatch.quotaLater(() =>
					this.#r.quotaWatch.observeQuota(a, s.id, { grok }),
				);
				why.push(usedUp(a.id, e.retryAt));
				continue;
			}
			await mkdir(dirname(file), { recursive: true, mode: 0o700 });
			// The session may have made a directory in it a link elsewhere.
			if (
				!`${await realpath(dirname(file))}/`.startsWith(
					`${await realpath(dir)}/`,
				)
			)
				throw new Error(`${out} is not in $FOX_ART_DIR`);
			// Another draw may have taken the name meanwhile.
			await copyFile(drawn, file, constants.COPYFILE_EXCL);
			const by = a.label ? `${a.label} (${a.id})` : a.id;
			await this.#r
				.ticketCall(s.ticket, s.id, "progress", {
					text: `${out} drawn by ${by}`,
				})
				.catch((e) =>
					// The picture is there and paid for: not a failed draw.
					this.#r.log(
						`ticket ${s.ticket}: ${out} drawn by ${by}: ${e.message}`,
					),
				);
			return { file, agent: a.id };
		}
		throw new Error(`cannot draw: ${why.join("; ")}`);
	}

	/**
	 * An artifact's path (FOX-323), from the root of the session's worktree,
	 * where it has to exist.
	 */
	async #artifactPath(
		s: { id: string; parent?: string },
		path: unknown,
	): Promise<string> {
		const wt = await this.#r.sessions.worktreeOf(s.id);
		if (s.parent || !wt)
			throw new Error("only the ticket's own session records artifacts");
		if (typeof path !== "string" || !path)
			throw new Error("ticket artifact needs a path");
		const file = resolve(wt.path, path);
		if (file !== wt.path && !file.startsWith(wt.path + sep))
			throw new Error(`${path} is not in the repo`);
		if (!existsSync(file))
			throw new Error(
				`${path} does not exist in ${wt.path} (give the path from the repo's root); no artifact was recorded`,
			);
		return relative(wt.path, file) || ".";
	}

	/** One `fox-runner ticket …` call from a session bound to a ticket. */
	async onTicketCli(sock: Socket, msg: Extract<ControlIn, { t: "ticket" }>) {
		const reply = (m: ControlOut) => {
			if (!sock.destroyed) sock.end(`${JSON.stringify(m)}\n`);
		};
		try {
			const s =
				typeof msg.token === "string" && msg.token
					? await this.#r.sessions.sessionByToken(msg.token)
					: undefined;
			const args =
				typeof msg.args === "object" && msg.args !== null ? msg.args : {};
			// FOX-131: the repo is the one its session was opened for, whatever
			// the CLI sent.
			if (msg.op === "repo.propose") {
				if (!s?.deployScript) throw new Error(NOT_DEPLOY_SESSION);
				const { script, note } = args;
				return reply({
					t: "worker.result",
					ok: true,
					result: await this.#r.ticketCall(undefined, s.id, msg.op, {
						repo: s.deployScript,
						script,
						note,
					}),
				});
			}
			if (typeof msg.op === "string" && msg.op.startsWith("concept.")) {
				if (!s?.concept && !s?.planner) throw new Error(NOT_CONCEPT_SESSION);
				return reply({
					t: "worker.result",
					ok: true,
					result: await this.#conceptCli(s, msg.op, args),
				});
			}
			if (!s)
				throw new Error(
					"no valid FOX_SESSION_TOKEN: run this from a ticket session",
				);
			if (msg.op === "draw")
				return reply({
					t: "worker.result",
					ok: true,
					result: await this.#draw(s, args),
				});
			if (typeof msg.op === "string" && msg.op.startsWith("followup."))
				return reply({
					t: "worker.result",
					ok: true,
					result: await this.#followups(s, msg.op, args),
				});
			// FOX-109: reading other tickets, for planners and every session
			// on a ticket alike; it writes nothing.
			if (msg.op === "list" || (msg.op === "show" && args.id !== undefined)) {
				canRead(s);
				return reply({
					t: "worker.result",
					ok: true,
					result: await this.#readTickets(s, msg.op, args),
				});
			}
			const draft = msg.op === "draft.create" || msg.op === "draft.update";
			// FOX-319: a session that drafts tickets names the one it is for.
			const drafts = s.planner || s.drafter;
			if (drafts && msg.op === "manual") {
				const { id: n, ...step } = args;
				const id = parseTicketId(n);
				if (id === undefined)
					throw new Error(
						"name the ticket the manual step is for: ticket manual N --title T --note N",
					);
				await this.#ownTicket(id, s.id);
				return reply({
					t: "worker.result",
					ok: true,
					result: await this.#r.ticketCall(id, s.id, msg.op, step),
				});
			}
			if (drafts && !draft)
				throw new Error(
					`${s.planner ? "a planner session may only create and update ticket drafts" : "this session may only create and update its own ticket drafts"} (ticket draft create|update), record manual steps on tickets it created (ticket manual N) and read tickets (ticket list, ticket show N), not ${String(msg.op)}`,
				);
			if (draft && !drafts)
				throw new Error(
					"ticket draft is for planner sessions and sessions the owner allowed to draft tickets",
				);
			let result: unknown;
			if (draft) {
				const { id, image, ...fields } = args;
				if (image !== undefined)
					fields.images = await this.#ownerImages(s.id, image);
				if (msg.op === "draft.create") {
					if (fields.repo === undefined)
						fields.repo = s.drafter
							? await this.#drafterRepo(s.id, s.cwd)
							: await this.#r.sessions.repoOf(s.id);
					fields.repo = this.#r.repos.repoName(fields.repo);
					// FOX-215: the link is the one its session was opened for,
					// whatever the CLI sent.
					fields.concept = s.planConcept?.id;
					result = await this.#r.ticketCall(undefined, s.id, msg.op, fields);
				} else {
					if (!Number.isSafeInteger(id) || (id as number) <= 0)
						throw new Error("ticket draft update needs a ticket id");
					if (s.drafter) await this.#ownTicket(id as number, s.id);
					if (fields.repo !== undefined)
						fields.repo = this.#r.repos.repoName(fields.repo);
					result = await this.#r.ticketCall(id as number, s.id, msg.op, fields);
				}
				return reply({ t: "worker.result", ok: true, result });
			}
			if (!s.ticket) throw new Error("this session is not working on a ticket");
			if (msg.op === "cost")
				throw new Error("the runner counts ticket cost itself");
			// start, refuse, accept… are the runner's own words to the hub.
			if (!SESSION_TICKET_OPS.includes(String(msg.op)))
				throw new Error(`unknown ticket command ${String(msg.op)}`);
			if (msg.op === "followup" && (s.parent || s.manager))
				throw new Error(
					"only the ticket's own session records followups, not a manager or its workers",
				);
			if (msg.op === "manual" && (s.parent || s.manager))
				throw new Error(
					"only the ticket's own session records manual steps, not a manager or its workers",
				);
			if (msg.op === "manual" && args.id !== undefined)
				throw new Error(
					"a ticket session records manual steps on its own ticket: leave out the ticket number",
				);
			if (msg.op === "ac" && (s.parent || s.manager))
				throw new Error(
					"only the ticket's own session review-checks criteria (ticket ac), not a manager or its workers",
				);
			if (msg.op === "artifact" && args.remove !== true)
				args.path = await this.#artifactPath(s, args.path);
			if (msg.op === "status" && args.status === "review") {
				const wt = await this.#r.sessions.worktreeOf(s.id);
				if (s.parent || (!s.manager && !wt))
					throw new Error(
						"only the ticket's own session hands it in for review",
					);
				// Refused before anything is pushed (the hub checks too).
				const badSubject = subjectProblem(args.subject);
				if (badSubject) throw new Error(badSubject);
				const { ticket: own } = (await this.#r.ticketCall(
					s.ticket,
					s.id,
					"show",
					{
						recent: 1,
					},
				)) as { ticket: Ticket };
				const missing = reviewChecked(own) ? uncheckedCriteria(own) : [];
				if (missing.length)
					throw new Error(notCheckedText(kindOf(own), missing));
				const noArtifact = artifactMissing(own);
				if (noArtifact) throw new Error(noArtifact);
				let repo: string;
				let base: string | undefined;
				if (s.manager) {
					if (typeof args.branch !== "string" || !args.branch)
						throw new Error(
							"ticket status review needs --branch B: the one branch with all of the ticket's work (merge your workers' branches into it first); Accept merges exactly that",
						);
					repo = (await this.#r.sessions.repoDirOf(s.id)) ?? s.cwd;
				} else {
					const w = wt as NonNullable<typeof wt>;
					if (args.branch !== undefined && args.branch !== w.branch)
						throw new Error(`you hand in your own branch, ${w.branch}`);
					args.branch = w.branch;
					repo = w.repo;
					base = w.base;
					const dirty = await worktreeDirty(w.path);
					if (dirty)
						throw new Error(
							`commit everything before handing in; uncommitted in ${w.path}:\n${dirty}`,
						);
				}
				const head = await deliveryHead(repo, String(args.branch));
				await requireBase(repo, head, base);
				const recorded = own.artifacts ?? [];
				const { gone } = await pathsIn(
					repo,
					head,
					recorded.map((a) => a.path),
				);
				const lost = recorded.filter((a) => gone.includes(a.path));
				if (lost.length)
					throw new Error(
						`not handed in: not in the commit you hand in: ${lost.map((a) => `artifact "${a.title}" (${a.path})`).join(", ")}. Commit the path, record the artifact again under the same title with the right one, or take it off with ticket artifact --title T --remove`,
					);
				await pushHandIn(repo, String(args.branch));
				args.head = head;
			}
			if (msg.op === "test") {
				const kind = args.kind;
				if (!isTestKind(kind))
					throw new Error("ticket test unit | ticket test e2e --file F");
				const files = Array.isArray(args.files)
					? args.files.filter((f): f is string => typeof f === "string")
					: undefined;
				// FOX-191: every kind of ticket, a --red run too.
				if (kind === "e2e" && !files?.length)
					throw new Error(
						"ticket test e2e needs --file F [--file F …]: name this ticket's own e2e files and the related ones. A ticket never runs the full e2e (the daily full test of main does); no tests were run",
					);
				// A manager's own cwd is a scratch dir: it tests one of its
				// workers' worktrees (--worker) or the main checkout.
				let cwd = s.cwd;
				let tested = s.id;
				if (typeof args.worker === "string" && args.worker) {
					if (!s.manager) throw new Error("--worker is for managers");
					if ((await this.#r.sessions.parentOf(args.worker)) !== s.id)
						throw new Error(`not your worker: ${args.worker}`);
					cwd = (await this.#r.sessions.cwdOf(args.worker)) ?? cwd;
					tested = args.worker;
				} else if (s.manager)
					cwd = (await this.#r.sessions.repoDirOf(s.id)) ?? cwd;
				// Its own worktree, never what git finds from the cwd: a session
				// can put a `.git` of its own there (FOX-316).
				const top =
					(await this.#r.sessions.worktreeOf(tested))?.path ??
					(await topOf(cwd));
				if (await hasSyncRemote(top))
					return reply({
						t: "worker.result",
						ok: true,
						result: await this.#r.testJobs.sendTestJob(
							s,
							top,
							kind,
							files,
							args.red === true,
						),
					});
				const run = await runTests(this.#r.sandbox, top, kind, s.ticket, {
					files,
					timeoutMs: this.#r.o.ticketTestTimeoutMs,
				});
				await this.#r.ticketCall(s.ticket, s.id, "test", {
					kind,
					pass: run.pass,
					fail: run.fail,
					ok: run.ok,
					criteria: run.criteria,
					timedOut: run.timedOut,
					unfinished: run.unfinished,
					...(run.files && { files: run.files }),
				});
				// FOX-112: a pass needs no output; its counts are in the fields.
				const { tail, ...lean } = run;
				result = run.ok ? lean : run;
			} else if (msg.op === "test.wait")
				// The full wait, whatever `testWaitMs` (a test's short first wait) says.
				result = await this.#r.testJobs.awaitTestJob(s, args.job, TEST_WAIT_MS);
			else {
				// FOX-176: the session names files; the hub gets small copies,
				// one after the other, each in as many frames as it takes (FOX-340).
				if (
					(msg.op === "blocker" || msg.op === "artifact") &&
					args.images !== undefined
				) {
					const images = await shrinkImages(
						Array.isArray(args.images) ? (args.images as ImageFiles[]) : [],
						(f) => this.#r.sessions.readable(s.id, f),
					);
					const upload = crypto.randomUUID();
					for (const image of images) {
						const text = JSON.stringify(packImage(image));
						for (let at = 0; at < text.length; at += IMAGE_PART)
							await this.#r.ticketCall(s.ticket, s.id, "blocker.image", {
								upload,
								part: text.slice(at, at + IMAGE_PART),
								last: at + IMAGE_PART >= text.length,
							});
					}
					args.images = images.length
						? { upload, count: images.length }
						: undefined;
				}
				result = await this.#r.ticketCall(s.ticket, s.id, msg.op, args);
			}
			if (msg.op === "status" && args.status === "review")
				void this.#r.accepts.checkMerges((result as Ticket).repo, [
					result as Ticket,
				]);
			if (msg.op === "show") {
				const { ticket } = result as { ticket: Ticket };
				result = ticket;
			}
			reply({ t: "worker.result", ok: true, result });
		} catch (e) {
			reply({ t: "worker.result", ok: false, error: (e as Error).message });
		}
	}

	/** FOX-145: the repo a drafting session is in (its drafts default to it). */
	async #drafterRepo(id: string, cwd: string): Promise<string> {
		const wt = await this.#r.sessions.worktreeOf(id);
		return wt?.repo ?? (await topOf(cwd).catch(() => cwd));
	}

	/** FOX-145, FOX-319: a drafting session writes only to tickets it created. */
	async #ownTicket(id: number, session: string): Promise<void> {
		// No `recent`: every event, so the created one is never cut off.
		const { events } = (await this.#r.ticketCall(id, session, "show", {})) as {
			events: TicketEvent[];
		};
		if (plannerOf(events) !== session)
			throw new Error(
				`${ticketRef(id)} was not created by this session; you may write only to tickets you created`,
			);
	}

	/**
	 * FOX-109: `ticket list` (default repo: a planner's, else its ticket's,
	 * which the hub looks up) and `ticket show N` (its newest events only).
	 */
	async #readTickets(
		s: CliSession,
		op: "list" | "show",
		args: Record<string, unknown>,
	): Promise<unknown> {
		if (op === "show") {
			const id = args.id;
			if (!Number.isSafeInteger(id) || (id as number) <= 0)
				throw new Error("ticket show N needs a ticket id");
			return this.#r.ticketCall(id as number, s.id, "show", {
				recent: SHOW_EVENTS,
			});
		}
		const { status, query } = args;
		return this.#r.ticketCall(s.planner ? undefined : s.ticket, s.id, "list", {
			repo: await this.#readRepo(s, args.repo),
			status,
			query,
		});
	}

	/** The repo a list is of: the one named, else the session's (a ticket's: the hub knows it). */
	async #readRepo(s: CliSession, named: unknown): Promise<unknown> {
		if (named === "all") return named;
		let repo = named ?? s.triage;
		if (repo === undefined && s.planner)
			repo = await this.#r.sessions.repoOf(s.id);
		else if (repo === undefined && s.drafter)
			repo = await this.#drafterRepo(s.id, s.cwd);
		return this.#r.repos.repoName(repo);
	}

	/**
	 * `ticket followup SUB` (FOX-362): every session that reads tickets may
	 * list, a ticket's own session meets one again, and only the triage
	 * session changes them, those of the repo it was opened for, whatever the
	 * CLI sent.
	 */
	async #followups(
		s: CliSession,
		op: string,
		args: Record<string, unknown>,
	): Promise<unknown> {
		if (op === "followup.list") {
			canRead(s);
			return this.#r.ticketCall(s.planner ? undefined : s.ticket, s.id, op, {
				...args,
				repo: await this.#readRepo(s, args.repo),
			});
		}
		if (op === "followup.seen") {
			if (!s.ticket || s.parent || s.manager)
				throw new Error(
					"only a ticket's own session records that it met a followup again",
				);
			return this.#r.ticketCall(s.ticket, s.id, op, args);
		}
		if (!TRIAGE_OPS.includes(op))
			throw new Error(
				"only the owner marks a followup acceptable, on the page",
			);
		if (!s.triage)
			throw new Error(
				"only the triage session the owner opened from the Follow-ups list grades, merges and closes followups",
			);
		return this.#r.ticketCall(undefined, s.id, op, { ...args, repo: s.triage });
	}
}
