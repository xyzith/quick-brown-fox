import { type Dirent, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	APP_NAME,
	bookingSize,
	bookingUsd,
	type ConceptLink,
	type GoalChange,
	handlesRepo,
	type LinkedConcept,
	limitOf,
	NOT_CONCEPT_SESSION,
	NOT_DEPLOY_SESSION,
	parseDailyResult,
	parseFollowupRef,
	parsePlannerReport,
	parseRunnerUsage,
	parseTicketId,
	parseTicketStops,
	quotaOk,
	REF_DELETE_OWNER_ONLY,
	type Repo,
	type RepoTests,
	type RunnerId,
	reassignBlock,
	runningOn,
	type SignedByDevice,
	type Ticket,
	type TicketOpFrame,
	type TicketRef,
	type TicketStatus,
	TRIAGE_OPS,
	ticketRef,
	withoutImages,
} from "@fox/shared";
import { serveStatic } from "@hono/node-server/serve-static";
import { createNodeWebSocket } from "@hono/node-ws";
import { Hono, type MiddlewareHandler } from "hono";
import { etag } from "hono/etag";
import { html } from "hono/html";
import type { WSContext } from "hono/ws";
import {
	type AccessKey,
	accessAuth,
	RUNNER_WS_PATH,
	requireAdmin,
	requireOwnOrigin,
	requireRunner,
} from "./access.ts";
import { ConceptError, ConceptStore } from "./concepts.ts";
import type { HubConfig } from "./config.ts";
import { DailyError, DailyStore, DailyTimer } from "./daily.ts";
import { DeviceListError, DeviceListStore } from "./devices.ts";
import { FAVICON, manifest, THEME_COLOR } from "./manifest.ts";
import { type Peer, Relay } from "./relay.ts";
import { listReports, readReport } from "./reports.ts";
import { listRepos, RepoError, type RepoSource, RepoStore } from "./repos.ts";
import { RunnerError, RunnerStore } from "./runners.ts";
import { Scheduler } from "./scheduler.ts";
import { fitShow, type ShowAnswer } from "./show-fit.ts";
import { StartGate } from "./start-gate.ts";
import { TestJobs } from "./test-jobs.ts";
import { testPlaces } from "./test-places.ts";
import { TicketError, type TicketStore } from "./tickets.ts";
import { PlannerUsageStore } from "./usage.ts";
import {
	WeeklyStore,
	WeeklyTimer,
	weeklyDraftArgs,
	weeklyOp,
} from "./weekly.ts";

export interface WebDirs {
	/** tsc output of tsconfig.web.json (hub/web + shared as ES modules). */
	distDir: string;
	/** Static files as-is (CSS). */
	assetsDir: string;
}

export interface AppDeps {
	config: HubConfig;
	accessKey: AccessKey;
	web?: WebDirs;
	/** Ticket storage; absent = no ticket API. */
	tickets?: TicketStore;
	/** The runner pairing table (default: empty, in memory). */
	runners?: RunnerStore;
	/** See RelayOptions.handshakeMs. */
	handshakeMs?: number;
	/**
	 * The repo list (FOX-128: a RepoStore in hub.db, or a fixed list in
	 * tests): tickets name its repos, the scheduler matches runners'
	 * self-checks against it, runners get it pushed, the page's repo pickers
	 * show it (/admin/api/repos). Pass the TicketStore's source. Only a
	 * RepoStore can add or change repos. Default empty.
	 */
	repos?: RepoSource;
	/**
	 * How often the scheduler re-evaluates (it also runs on every change) and
	 * the browsers' status frame is checked for a change by time alone.
	 * Default RERUN_MS.
	 */
	scheduleMs?: number;
	/** The daily full test's settings and records (default: empty, in memory). */
	daily?: DailyStore;
	/** The weekly check's settings and results (default: empty, in memory). */
	weekly?: WeeklyStore;
	/** The shared device list (default: empty, in memory). */
	devices?: DeviceListStore;
	/** Planner sessions' usage (FOX-98; default: empty, in memory). */
	plannerUsage?: PlannerUsageStore;
	/** The owner's concepts (FOX-138; default: empty, in memory). */
	concepts?: ConceptStore;
	/** The folder whose subfolders hold the reports (see reports.ts). Default: none, no reports. */
	reportsDir?: string;
	/** How often the daily test's and the weekly check's timers look at the clock. Default 30s. */
	dailyMs?: number;
	/** The hub clock for scheduling (tests move it). Default Date.now. */
	now?: () => number;
	/** See OFFLINE_GRACE_MS (tests shorten it). */
	offlineGraceMs?: number;
	/** See TEST_YIELD_MS (tests shorten it). */
	testYieldMs?: number;
	/** See RelayOptions.hubCommit. */
	hubCommit?: () => string | undefined;
	log?: (m: string) => void;
}

/**
 * How long a test job waits in the queue, every runner that could take it
 * offline, before its session may end its turn and its ticket give up its
 * runner slot (FOX-161).
 */
export const TEST_YIELD_MS = 5 * 60_000;

const defaultWeb: WebDirs = {
	distDir: fileURLToPath(new URL("../dist/web", import.meta.url)),
	assetsDir: fileURLToPath(new URL("../web/assets", import.meta.url)),
};

/** Changes on every build: newest mtime of any file under the build output and assets. */
function buildVersion(web: WebDirs): string {
	let newest = 0;
	const walk = (dir: string) => {
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			const p = join(dir, e.name);
			if (e.isDirectory()) walk(p);
			else newest = Math.max(newest, statSync(p).mtimeMs);
		}
	};
	walk(web.distDir);
	walk(web.assetsDir);
	return Math.floor(newest).toString(36);
}

/**
 * Only our own files; no inline script or style. Frames: the background
 * Access renewal (/admin/renew, FOX-53), whose redirects pass through the
 * Access team domain.
 */
const csp = (issuer: string) =>
	[
		"default-src 'self'",
		`frame-src 'self' ${new URL(issuer).origin}`,
		"script-src 'self'",
		"style-src 'self'",
		"connect-src 'self'",
		"img-src 'self' data:",
		"base-uri 'none'",
		"form-action 'none'",
		"frame-ancestors 'none'",
	].join("; ");

/** The renewal page: nothing to load, and only our own page may frame it. */
const RENEW_CSP = "default-src 'none'; frame-ancestors 'self'";

function page(title: string, body: ReturnType<typeof html>) {
	return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
</head>
<body>${body}</body>
</html>`;
}

function peer(ws: WSContext): Peer {
	return {
		send: (data) => ws.send(data),
		close: (code, reason) => ws.close(code, reason),
	};
}

export function createApp({
	config,
	accessKey,
	web = defaultWeb,
	tickets,
	runners = new RunnerStore(":memory:"),
	handshakeMs,
	repos = [],
	scheduleMs,
	daily = new DailyStore(":memory:"),
	weekly = new WeeklyStore(":memory:"),
	devices = new DeviceListStore(":memory:"),
	plannerUsage = new PlannerUsageStore(":memory:"),
	concepts = new ConceptStore(":memory:"),
	reportsDir,
	dailyMs,
	now,
	offlineGraceMs: graceMs,
	testYieldMs = TEST_YIELD_MS,
	hubCommit,
	log,
}: AppDeps) {
	const repoList = () => listRepos(repos);
	const app = new Hono();
	const { upgradeWebSocket, injectWebSocket } = createNodeWebSocket({ app });
	const relay = new Relay({
		store: runners,
		handshakeMs,
		now,
		graceMs,
		statusMs: scheduleMs,
		hubCommit,
		repos: () => repoList(),
		deviceLists: () => devices.lists(),
		log,
	});
	if (tickets) tickets.runnerName = (id) => relay.nameOf(id);
	// The account's quota and offline times (FOX-56) for every start decision.
	const runner = (id: RunnerId, agent?: string) =>
		relay.schedulingState(id, agent);
	let scheduler: Scheduler | undefined;
	// Every ticket start is checked against its runner's limit and quota
	// (#54); a start let through holds its place until op start.
	const gate = new StartGate({
		tickets: () => tickets?.list() ?? [],
		runner,
		limits: () => runners.limits(),
		now,
	});
	if (tickets) {
		scheduler = new Scheduler({
			tickets: () => gate.withHolds(tickets.scheduled(runners.order()[0])),
			runner,
			send: (to, f) => relay.toRunner(to, f),
			order: () => relay.agentOrder(),
			limits: () => runners.limits(),
			repos,
			intervalMs: scheduleMs,
			graceMs,
			now,
			log,
		});
		scheduler.start();
		const s = scheduler;
		relay.onRunnerChange = (id) => s.runnerChanged(id);
		relay.onTicketChanged = () => s.evaluate();
		relay.onSchedulingChange = () => s.evaluate();
	}
	if (tickets)
		relay.unfinishedOn = (runner, agent) =>
			tickets
				.list()
				.filter(
					(t) =>
						t.ranOn === runner &&
						t.agent === agent &&
						t.status !== "done" &&
						t.status !== "cancelled",
				)
				.map((t) => t.id);
	/** The tickets of these followups changed: a draft was linked to them. */
	const followupsChanged = (refs: unknown) => {
		for (const ref of Array.isArray(refs) ? refs : []) {
			const at = parseFollowupRef(ref);
			if (at) relay.ticketChanged(at.ticket);
		}
	};
	if (tickets)
		relay.onTicket = (f, from) => {
			if (f.op === "draft.create") {
				const t = tickets.draftCreate(
					f.session,
					weeklyDraftArgs(weekly, f.session, f.args),
				);
				daily.drafted(f.session, t.id);
				weekly.drafted(f.session, t.id);
				relay.ticketChanged(t.id);
				followupsChanged(f.args.followups);
				const origin = tickets.followupDrafted(f.session, t.id);
				if (origin !== undefined) relay.ticketChanged(origin);
				return t;
			}
			if (f.op === "planner.closed") {
				daily.plannerClosed(f.session);
				weekly.ended(
					f.session,
					"the chat was closed before the check finished",
				);
				const origin = tickets.plannerClosed(f.session);
				if (origin !== undefined) relay.ticketChanged(origin);
				return {};
			}
			if (f.op === "planner.drafts")
				return { open: tickets.openDrafts(f.session) };
			// A runner's own, whichever runner (FOX-68).
			if (
				[
					"reviews",
					"squashes",
					"squash",
					"merge.check",
					"artifact.paths",
					"artifact.checked",
					"repo",
					"draw.agents",
					"deploy",
					"deploy.state",
				].includes(f.op) &&
				f.session !== "runner"
			)
				throw new TicketError(`${f.op} is the runner's own`);
			if (f.op === "reviews") return tickets.reviewsIn(f.args.repo);
			if (f.op === "squashes") return tickets.squashesIn(f.args.repo);
			if (f.op === "merge.check" && f.ticket !== undefined) {
				const { ticket, changed } = tickets.setMergeCheck(f.ticket, f.args);
				if (changed) relay.ticketChanged(f.ticket);
				return ticket;
			}
			// FOX-323: which done tickets' artifacts are still on the base.
			if (f.op === "artifact.paths") return tickets.artifactPaths(f.args.repo);
			if (f.op === "artifact.checked") {
				for (const id of tickets.setArtifactPaths(f.args))
					relay.ticketChanged(id);
				return {};
			}
			// FOX-128: a runner reading one repo's settings (clone, deploy).
			if (f.op === "repo") {
				const name = (f.args as { name?: unknown }).name;
				const r = repoList().find((x) => x.name === name);
				if (!r) throw new TicketError(`no repo named ${String(name)}`);
				return r;
			}
			// FOX-347: what runner `from` says of a deploy, to the one that asked.
			if (f.op === "deploy.state") {
				const { to, job, ok, text } = f.args as Record<string, unknown>;
				const sent = relay.toRunner(String(to), {
					t: "deploy.state",
					job: String(job),
					from,
					...(typeof ok === "boolean" && { ok }),
					...(typeof text === "string" && { text }),
				});
				return { sent };
			}
			// FOX-217: who may draw for that runner's art tickets.
			if (f.op === "draw.agents") return { agents: relay.drawAgents(from) };
			// FOX-109: a session reading the list; `ticket` is its own, if any.
			if (f.op === "list") return tickets.sessionList(f.args, f.ticket);
			if (f.op === "followup.list")
				return tickets.sessionFollowups(f.args, f.ticket);
			if (TRIAGE_OPS.includes(f.op)) {
				const t = tickets.triageFollowup(f.session, f.args.repo, f.op, f.args);
				relay.ticketChanged(t.id);
				return t;
			}
			if (f.ticket === undefined) throw new TicketError("needs a ticket id");
			// The runner's own (#54): sessions cannot send them.
			if (
				(f.op === "start.check" ||
					f.op === "start.release" ||
					f.op === "start.refused") &&
				f.session !== "runner"
			)
				throw new TicketError(`${f.op} is the runner's own`);
			// FOX-347: a deploy for the runner the repo's settings name. Only
			// passed on: that runner checks it against the owner's signature.
			if (f.op === "deploy") {
				const t = tickets.get(f.ticket);
				if (t?.status !== "review")
					throw new TicketError(`${ticketRef(f.ticket)} is not in review`);
				const { to, job, commit } = f.args as Record<string, unknown>;
				const sent = relay.toRunner(String(to), {
					t: "deploy.job",
					job: String(job),
					ticket: t.id,
					repo: t.repo,
					commit: String(commit),
					from,
				});
				return { sent };
			}
			if (f.op === "start.check") {
				gate.check(f.ticket, from, agentArg(f.args));
				return {};
			}
			// FOX-97: the images a start checks the grant over and sends
			// to the new session; no other frame carries them (MAX_FRAME).
			if (f.op === "images") {
				if (f.session !== "runner")
					throw new TicketError("images is the runner's own");
				// FOX-218: those of one answer, a frame each.
				if (typeof f.args.at === "string")
					return { images: tickets.answerImages(f.ticket, f.args.at) };
				const t = tickets.get(f.ticket);
				if (!t) throw new TicketError(`no ticket ${ticketRef(f.ticket)}`);
				return { images: t.images ?? [] };
			}
			// The runner did not start a ticket that is not its own (FOX-65).
			if (f.op === "start.refused") {
				const t = tickets.runnerNote(
					f.ticket,
					typeof f.args.reason === "string"
						? relay.named(f.args.reason)
						: f.args.reason,
				);
				relay.ticketChanged(f.ticket);
				return t;
			}
			// FOX-102: the runner's cleanup after a cancel, for the log.
			if (f.op === "cleanup") {
				if (f.session !== "runner")
					throw new TicketError("cleanup is the runner's own");
				const t = tickets.runnerNote(f.ticket, f.args.text);
				relay.ticketChanged(f.ticket);
				return t;
			}
			// Every ticket's again on each connect: only news is told (FOX-298).
			if (f.op === "cost") {
				const { ticket, changed } = tickets.setCost(
					f.ticket,
					f.args.usd,
					from,
					parseRunnerUsage(f.args),
				);
				if (changed) relay.ticketChanged(f.ticket);
				return ticket;
			}
			if (f.op === "start.release") {
				if (gate.release(f.ticket, from)) scheduler?.evaluate();
				return {};
			}
			if (f.op === "start" || f.op === "refuse") gate.release(f.ticket, from);
			if (f.op === "followup.seen") {
				const t = tickets.followupSeen(f.ticket, f.session, f.args);
				relay.ticketChanged(t.id);
				return t;
			}
			// FOX-312: a blocker's (or artifact's) pictures come in frames before it.
			if (f.op === "blocker.image") {
				tickets.addBlockerImage(f.ticket, f.args);
				return {};
			}
			const r =
				f.op === "start"
					? tickets.start(f.ticket, f.session, from, agentArg(f.args))
					: f.op === "refuse"
						? tickets.refuse(
								f.ticket,
								String(f.args.reason ?? "refused"),
								typeof f.args.text === "string" ? f.args.text : undefined,
							)
						: f.op === "draft.update"
							? tickets.draftUpdate(
									f.ticket,
									f.session,
									weeklyDraftArgs(weekly, f.session, f.args, f.ticket),
								)
							: f.op === "squash"
								? tickets.addSquash(f.ticket, f.args)
								: f.op === "accept"
									? tickets.accept(f.ticket, {
											...f.args,
											...(typeof f.args.text === "string" && {
												text: relay.named(f.args.text),
											}),
										})
									: tickets.sessionOp(f.ticket, f.session, f.op, f.args);
			if (f.op !== "show" && f.op !== "ref") relay.ticketChanged(f.ticket);
			if (f.op === "draft.update") followupsChanged(f.args.followups);
			return r;
		};
	/** The owner switched `repo` to the Claude cloud. */
	const inCloud = (repo: string) =>
		repos instanceof RepoStore && repos.cloud(repo);
	/** The runner whose Claude cloud task runs `repo`'s tests (FOX-322): switched on, and one is online. */
	const cloudRunner = (repo: string, skip: readonly RunnerId[] = []) =>
		inCloud(repo)
			? runners
					.order()
					.find((id) => !skip.includes(id) && relay.sendsToCloud(id))
			: undefined;
	// The daily full test (FOX-70): its own timer, never the scheduler's
	// limits or quota; its result is a runner op of its own.
	const dailyTimer = new DailyTimer({
		store: daily,
		repos,
		takesTests: (id) => relay.takesTests(id),
		send: (id, f) => relay.toRunner(id, f),
		cloudRunner,
		repoOff: (id) => runners.repoOff()[id] ?? [],
		name: (id) => relay.nameOf(id),
		intervalMs: dailyMs,
		now,
		log,
	});
	dailyTimer.start();
	// The weekly check (FOX-261): like the daily test, never the scheduler's.
	const weeklyTimer = new WeeklyTimer({
		store: weekly,
		blocked: (id, repo) => {
			const state = relay.runnerState(id);
			const { online, quota } = state;
			const name = relay.nameOf(id);
			if (!online) return `${name} was offline`;
			if (!handlesRepo(state, repo)) return `${name} does not handle this repo`;
			if (!quotaOk(quota, (now ?? Date.now)()))
				return `${name} was short of quota${quota?.reason ? ` (${quota.reason})` : ""}`;
		},
		send: (id, f) => relay.toRunner(id, f),
		waiting: (id) => tickets?.get(id)?.status === "draft",
		intervalMs: dailyMs,
		now,
		log,
	});
	weeklyTimer.start();
	const ticketOp = relay.onTicket;
	/** FOX-179: ids of deferred RED jobs not finished yet (memory, like the queue). */
	const deferredRed = new Set<string>();
	// FOX-122: ticket sessions' tests, queued and handed to a free runner.
	const testJobs = tickets
		? new TestJobs({
				order: () => runners.order(),
				takesTests: (id) => relay.takesTests(id),
				conn: (id) => relay.connOf(id),
				caps: () => runners.caps(),
				repoOff: () => runners.repoOff(),
				limits: () => runners.testLimits(),
				grantOf: (id) => tickets.get(id)?.authorization,
				send: (id, f) => relay.toRunner(id, f),
				cloudRunner,
				finished: (j) => {
					// FOX-179: a deferred RED job (any of them, a rerun too) that
					// ends after a later e2e run of its ticket was recorded does
					// not replace that newer run.
					const red = deferredRed.delete(j.id);
					const e2e = tickets.get(j.ticket)?.tests.e2e;
					if (red && e2e && Date.parse(e2e.at) > j.queuedAt) return;
					const { pass, fail, ok, criteria, timedOut, unfinished } =
						j.result ?? {};
					try {
						ticketOp?.(
							{
								t: "ticket",
								rid: j.id,
								ticket: j.ticket,
								session: j.session,
								op: "test",
								args: {
									kind: j.kind,
									pass,
									fail,
									ok,
									criteria,
									timedOut,
									unfinished,
									...(j.files && { files: j.files }),
									...(j.cloud && { cloud: j.cloud }),
								},
							},
							j.runner ?? "",
						);
					} catch (e) {
						log?.(
							`test job ${j.id}: run not recorded: ${(e as Error).message}`,
						);
					}
				},
				// FOX-161: a ticket that gave up its slot for this job counts
				// as running again until its runner wakes the session.
				// FOX-179: one waiting for a RED job too, once both ended.
				ended: (j) => {
					const w = tickets.get(j.ticket)?.waitingTest;
					if (!w || (w.job !== j.id && w.red !== j.id)) return;
					if (
						!jobEnded(j.ticket, w.job) ||
						(w.red && !jobEnded(j.ticket, w.red))
					)
						return;
					if (tickets.testWaitOver(j.ticket, w.job, false))
						relay.ticketChanged(j.ticket);
				},
				now,
				log,
			})
		: undefined;
	/** Test job `id` of the ticket is done, or gone (a hub restart lost it). */
	const jobEnded = (ticket: number, id: string) => {
		try {
			return testJobs?.status(ticket, id).state === "done";
		} catch {
			return true;
		}
	};
	if (testJobs) {
		const runnerChange = relay.onRunnerChange;
		relay.onRunnerChange = (id) => {
			runnerChange?.(id);
			testJobs.dispatch();
		};
		const schedulingChange = relay.onSchedulingChange;
		relay.onSchedulingChange = () => {
			schedulingChange?.();
			testJobs.dispatch();
		};
	}
	if (tickets) {
		tickets.checkConcept = ({ id, goals, refs = [] }) => {
			concepts.checkGoals(id, goals);
			concepts.checkRefs(id, refs);
		};
		tickets.readRefs = ({ id, refs = [] }) => concepts.readRefs(id, refs);
		// FOX-215: its goals are reached. A concept deleted since has none.
		tickets.onDone = ({ concept }) => {
			if (!concept?.goals.length || !concepts.find(concept.id)) return;
			concepts.tick(concept.id, concept.goals);
			relay.conceptsChanged();
		};
	}
	relay.onTicket = (f, from) => {
		if (testJobs && f.op.startsWith("test.")) return testOp(testJobs, f, from);
		// A planner's absolute usage (FOX-98): one row per runner + session.
		if (f.op === "planner.usage") {
			const u = parsePlannerReport(f.args);
			if (!u) throw new TicketError("planner.usage: malformed");
			plannerUsage.set(from, f.session, u);
			return {};
		}
		if (f.op === "session.stops") {
			if (f.session !== "runner")
				throw new TicketError(`${f.op} is the runner's own`);
			const stops = parseTicketStops(f.args.stops);
			if (!stops) throw new TicketError("session.stops: malformed");
			for (const id of tickets?.setStops(from, stops) ?? [])
				relay.ticketChanged(id);
			return {};
		}
		if (f.op === "repo.propose") return proposeOp(f);
		if (f.op === "weekly.opened" || f.op === "weekly.ended")
			return weeklyOp(weekly, f, from);
		if (f.op.startsWith("concept.")) return conceptOp(f);
		if (f.op !== "daily.result") {
			if (!ticketOp) throw new Error("tickets are not enabled");
			const r = leanResult(ticketOp(f, from));
			// FOX-198: the planner sees how big its draft is; never stored.
			if (f.op === "draft.create" || f.op === "draft.update") {
				const t = r as Ticket;
				const total = relay.biggestTotal(t, repoList());
				return { ...t, bookingSize: bookingSize(bookingUsd(t), total) };
			}
			return f.op === "show" ? fitShow(r as ShowAnswer) : r;
		}
		if (f.session !== "runner")
			throw new TicketError(`${f.op} is the runner's own`);
		const r = parseDailyResult(f.args);
		if (!r || !repoList().some((x) => x.name === r.repo))
			throw new TicketError("daily.result: malformed or not a listed repo");
		const at = new Date((now ?? Date.now)()).toISOString();
		return { id: daily.add({ ...r, at }, from).id };
	};
	// FOX-131: the runner names the repo its session was opened for; the
	// proposal is only kept for the owner, nothing runs it.
	const proposeOp = (f: TicketOpFrame) => {
		const { repo, script, note } = f.args;
		if (typeof repo !== "string" || f.session === "runner")
			throw new TicketError(NOT_DEPLOY_SESSION);
		if (!(repos instanceof RepoStore))
			throw new TicketError("This hub's repo list cannot be changed");
		try {
			repos.propose(repo, { script, note });
		} catch (e) {
			throw e instanceof RepoError ? new TicketError(e.message) : e;
		}
		relay.reposChanged();
		return { repo, proposed: true };
	};
	// FOX-138: the runner names the one concept the session may change (its
	// binding is in the session's meta there, never the session's own word);
	// it lets the session read the others (FOX-215).
	const conceptOp = (f: TicketOpFrame) => {
		if (f.session === "runner") throw new TicketError(NOT_CONCEPT_SESSION);
		const { id, ...c } = f.args;
		try {
			if (f.op === "concept.list") return { concepts: concepts.list() };
			if (f.op === "concept.show") return concepts.get(id as number);
			if (f.op === "concept.ref") return refOp(id as number, c);
			const saved =
				f.op === "concept.create"
					? concepts.add(c, f.session)
					: f.op === "concept.goal"
						? concepts.changeGoal(id as number, c as unknown as GoalChange)
						: concepts.save(id as number, c, f.session);
			relay.conceptsChanged();
			return {
				id: saved.id,
				title: saved.title,
				rev: saved.rev,
				goals: saved.goals,
			};
		} catch (e) {
			if (!(e instanceof ConceptError)) throw e;
			throw new TicketError(
				e.status === 409
					? `${e.message}: read it again with ${
							f.op === "concept.ref"
								? `"concept ref show ${c.ref}", then edit`
								: '"concept show", then update'
						} that version`
					: e.message,
			);
		}
	};
	/** FOX-272. A session never deletes one: that is the owner's. */
	const refOp = (
		id: number,
		{ action, ref, ...c }: Record<string, unknown>,
	) => {
		if (action === "show") return concepts.getRef(id, String(ref));
		if (action !== "add" && action !== "edit")
			throw new TicketError(REF_DELETE_OWNER_ONLY);
		const { text, ...saved } =
			action === "add"
				? concepts.addRef(id, c)
				: concepts.saveRef(id, String(ref), c);
		relay.conceptsChanged();
		return saved;
	};
	const testOp = (q: TestJobs, f: TicketOpFrame, from: RunnerId) => {
		if (f.op === "test.result" || f.op === "test.running") {
			if (f.session !== "runner")
				throw new TicketError(`${f.op} is the runner's own`);
			return f.op === "test.result"
				? q.finish(from, f.args)
				: q.running(from, f.args);
		}
		if (f.ticket === undefined || f.session === "runner")
			throw new TicketError(`${f.op} is a ticket session's`);
		if (f.op === "test.job") {
			const t = tickets?.get(f.ticket);
			if (t?.status !== "running")
				throw new TicketError(`${ticketRef(f.ticket)} is not running`);
			return q.submit(f.ticket, f.session, { ...f.args, repo: t.repo });
		}
		if (f.op === "test.status") {
			const j = q.status(f.ticket, f.args.job);
			// FOX-179: a deferred RED job's result reaches the session now.
			if (j.state === "done" && tickets?.redSeen(f.ticket, j.id))
				relay.ticketChanged(f.ticket);
			return {
				job: j.id,
				state: j.state,
				commit: j.commit,
				...(j.runner && {
					ranOn: j.cloud ? "Claude cloud" : relay.nameOf(j.runner),
				}),
				...(j.result && { result: j.result }),
				...(j.error && { error: relay.named(j.error) }),
				...(j.state === "queued" && {
					waitingFor: q
						.waitingOn(j)
						.map((w) => `${relay.nameOf(w.runner)} (${w.why})`),
					yieldable: q.yieldable(j, testYieldMs),
				}),
			};
		}
		if (f.op === "test.yield") return testYield(q, f.ticket, f.args.job);
		if (f.op === "test.defer") return testDefer(q, f.ticket, f.args.job);
		if (f.op === "test.wake") return testWake(f.ticket, f.args.job);
		throw new TicketError(`unknown ticket op ${f.op}`);
	};
	// FOX-161: the session stops waiting for a job whose runners are all
	// offline; its ticket gives up its runner slot (checked here again).
	const testYield = (q: TestJobs, ticket: number, job: unknown) => {
		const j = q.status(ticket, job);
		if (!q.yieldable(j, testYieldMs))
			throw new TicketError(
				`test job ${j.id} does not wait for offline runners only`,
			);
		const runners = q.waitingOn(j).map((w) => w.runner);
		// FOX-179: the ticket's deferred RED job is waited for too.
		const red = tickets?.get(ticket)?.redTest?.job;
		tickets?.waitTest(ticket, {
			job: j.id,
			kind: j.kind,
			runners,
			...(red && red !== j.id && { red }),
		});
		relay.ticketChanged(ticket);
		return { job: j.id, runners: runners.map((id) => relay.nameOf(id)) };
	};
	// FOX-179: a feature ticket's RED e2e job whose runners are all offline
	// waits in the queue while the session goes on; the ticket keeps its slot.
	const testDefer = (q: TestJobs, ticket: number, job: unknown) => {
		const j = q.status(ticket, job);
		if (j.kind !== "e2e" || !q.yieldable(j, testYieldMs))
			throw new TicketError(
				`test job ${j.id} is no e2e job waiting for offline runners only`,
			);
		tickets?.deferRed(ticket, j.id, j.commit);
		deferredRed.add(j.id);
		relay.ticketChanged(ticket);
		return {
			job: j.id,
			commit: j.commit,
			runners: q.waitingOn(j).map((w) => relay.nameOf(w.runner)),
		};
	};
	// FOX-161: the runner may wake the session of a job that ended (or that
	// a hub restart lost) once the ticket has a slot on its runner again;
	// till then it counts as running, so no ready ticket takes that slot.
	const testWake = (ticket: number, job: unknown) => {
		const t = tickets?.get(ticket);
		if (
			typeof job !== "string" ||
			t?.status !== "running" ||
			t.waitingTest?.job !== job
		)
			throw new TicketError(
				`${ticketRef(ticket)} no longer waits for test job ${String(job)}`,
			);
		for (const id of [job, t.waitingTest.red])
			if (id && !jobEnded(ticket, id))
				throw new TicketError(`test job ${id} has not ended`);
		const on = t.ranOn;
		// Other tickets still waiting for tests, due or not, are left out:
		// due ones hold the slot against ready tickets (runningOn), not
		// against each other, else several due ones block each other for good.
		const others = gate
			.withHolds(tickets?.list() ?? [])
			.filter((x) => x.id !== ticket && !x.waitingTest);
		const go =
			!on || runningOn(others, on).length < limitOf(runners.limits(), on);
		if (tickets?.testWaitOver(ticket, job, go)) relay.ticketChanged(ticket);
		return { go };
	};
	app.use("*", accessAuth(config, accessKey));

	// Only the title (FOX-277): no email, no link, no hint that /admin exists.
	app.get("/", (c) => c.html(page(APP_NAME, html`<h1>${APP_NAME}</h1>`)));

	app.get(
		RUNNER_WS_PATH,
		requireRunner,
		upgradeWebSocket(() => {
			let p: Peer | undefined;
			return {
				onOpen: (_e, ws) => {
					p = peer(ws);
					relay.runnerConnected(p);
				},
				onMessage: (e, _ws) => {
					if (p && typeof e.data === "string")
						void relay.runnerMessage(p, e.data);
				},
				onClose: () => {
					if (p) relay.runnerClosed(p);
				},
			};
		}),
	);

	const adminCsp = csp(config.issuer);
	const admin = new Hono();
	admin.use("*", requireAdmin);
	// Lets an open page see that a deploy replaced the code it runs.
	admin.use("/api/*", async (c, next) => {
		await next();
		c.header("X-Fox-Version", buildVersion(web));
	});
	admin.get("/", (c) => {
		const v = buildVersion(web);
		c.header("Content-Security-Policy", adminCsp);
		c.header("Cache-Control", "no-cache");
		return c.html(html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="${THEME_COLOR}">
<title>${APP_NAME}</title>
<link rel="icon" type="image/png" sizes="48x48" href="${FAVICON}">
<link rel="manifest" href="/admin/manifest.webmanifest" crossorigin="use-credentials">
<link rel="stylesheet" href="/admin/assets/${v}/app.css">
<script type="module" blocking="render" src="/admin/static/${v}/hub/web/src/theme.js"></script>
<script type="module" src="/admin/static/${v}/hub/web/src/app.js"></script>
</head>
<body><fox-app></fox-app></body>
</html>`);
	});
	// Its link carries the Access cookie (crossorigin="use-credentials").
	admin.get("/manifest.webmanifest", (c) => {
		c.header("Cache-Control", "no-cache");
		return c.json(manifest, 200, {
			"Content-Type": "application/manifest+json",
		});
	});
	// The version is in the path (relative module imports keep it), so these
	// can be cached for good. Cloudflare rewrites Cache-Control on .js/.css
	// anyway (Browser Cache TTL), which is why unversioned URLs went stale.
	const immutable: MiddlewareHandler = async (c, next) => {
		await next();
		if (c.res.status === 200)
			c.header("Cache-Control", "public, max-age=31536000, immutable");
	};
	admin.get(
		"/static/:v/*",
		immutable,
		serveStatic({
			root: web.distDir,
			rewriteRequestPath: (p) => p.replace(/^\/admin\/static\/[^/]+/, ""),
		}),
	);
	admin.get(
		"/assets/:v/*",
		immutable,
		serveStatic({
			root: web.assetsDir,
			rewriteRequestPath: (p) => p.replace(/^\/admin\/assets\/[^/]+/, ""),
		}),
	);
	admin.get(
		"/ws",
		requireOwnOrigin,
		upgradeWebSocket(() => {
			let conn: string | undefined;
			return {
				onOpen: (_e, ws) => {
					conn = relay.browserConnected(peer(ws));
				},
				onMessage: (e) => {
					if (conn && typeof e.data === "string")
						relay.browserMessage(conn, e.data);
				},
				onClose: () => {
					if (conn) relay.browserClosed(conn);
				},
			};
		}),
	);
	// Background Access renewal (FOX-53): the page loads this in a hidden
	// iframe; on the way, Access re-issues an expired app token from the
	// global session. The page then re-reads /api/session.
	admin.get("/renew", (c) => {
		c.header("Content-Security-Policy", RENEW_CSP);
		c.header("Cache-Control", "no-store");
		return c.html(page(APP_NAME, html`<p>ok</p>`));
	});
	// The Access JWT this request came with: when it was issued and expires.
	admin.get("/api/session", (c) => {
		const { iat, exp } = c.get("identity");
		c.header("Cache-Control", "no-store");
		// now: the hub clock in seconds, with its fraction (the page's skew).
		return c.json({ iat, exp, now: Date.now() / 1000 });
	});
	if (tickets)
		admin.route(
			"/api/tickets",
			ticketApi(
				tickets,
				relay,
				(id) => {
					// The owner's move wins over a start in flight (FOX-65).
					scheduler?.forget(id);
					gate.drop(id);
					scheduler?.evaluate();
				},
				concepts,
			),
		);
	// FOX-184: the session list's planning marks ({} without a ticket store).
	admin.get("/api/planning", (c) =>
		c.json({ planning: tickets?.planning() ?? {} }),
	);
	admin.route("/api/repos", repoApi(repos, repoList, relay, tickets));
	admin.route("/api/runners", runnerApi(relay));
	admin.route(
		"/api/daily",
		dailyApi(daily, dailyTimer, runners, repoList, () =>
			testJobs
				? testPlaces({
						repos: repoList(),
						cloud: inCloud,
						timer: dailyTimer,
						jobs: testJobs,
					})
				: [],
		),
	);
	admin.route(
		"/api/devices",
		devicesApi(devices, relay, (kid) => ({
			repos: repoList()
				.filter((r) => r.config?.from === kid)
				.map((r) => r.name),
			weekly: weekly.active()?.from === kid,
			tickets: (tickets?.list() ?? [])
				.filter(
					(t) =>
						(t.status === "ready" || t.status === "running") &&
						t.authorization?.from === kid,
				)
				.map(({ id, title, status }) => ({ id, title, status })),
		})),
	);
	admin.route("/api/weekly", weeklyApi(weeklyTimer, runners));
	admin.route("/api/concepts", conceptApi(concepts, relay, tickets));
	admin.get("/api/reports", async (c) => c.json(await listReports(reportsDir)));
	admin.get("/api/reports/:source/:name", async (c) => {
		const { source, name } = c.req.param();
		const text = await readReport(reportsDir, source, name);
		return text === undefined
			? c.json({ error: "No such report" }, 404)
			: c.json({ text });
	});
	admin.get("/api/usage", (c) =>
		c.json({
			planners: plannerUsage.list(),
			tickets: tickets?.usage() ?? [],
		}),
	);
	app.route("/admin", admin);

	/**
	 * Stops the hub's own timers: the scheduler's re-run, the relay's status
	 * check, the daily timer and the weekly one (tests stopping a hub; FOX-82). Safe to call
	 * again. The stores passed in stay open: they are the caller's.
	 */
	const close = () => {
		scheduler?.close();
		relay.close();
		dailyTimer.stop();
		weeklyTimer.stop();
	};
	return { app, injectWebSocket, relay, scheduler, daily: dailyTimer, close };
}

/** Writes need `X-Fox: 1` (see ticketApi). */
const writeHeader: MiddlewareHandler = async (c, next) => {
	if (c.req.method !== "GET" && c.req.header("x-fox") !== "1")
		return c.json({ error: "missing X-Fox header" }, 403);
	await next();
};

/**
 * The repo list (FOX-128), owner-only. GET lists every repo with its settings
 * and whether they are signed; POST adds one and PUT changes one, each a
 * `repo.config` envelope the owner's device signed (the runners check it
 * against their devices.json; the hub only stores it). DELETE takes one off
 * the list and cancels its drafts (FOX-134), unsigned: it leaves nothing a
 * runner could run. DELETE of a repo's proposal drops the deploy script an
 * agent proposed (FOX-131). PUT /:name/cloud says whether its tests run in the
 * Claude cloud (FOX-322), unsigned: the runner checks each job's grant itself.
 */
function repoApi(
	source: RepoSource,
	list: () => readonly Repo[],
	relay: Relay,
	tickets?: TicketStore,
) {
	const api = new Hono();
	api.use("*", writeHeader);
	api.onError((e, c) => {
		if (e instanceof RepoError) return c.json({ error: e.message }, e.status);
		if (e instanceof TicketError) return c.json({ error: e.message }, 400);
		return c.json({ error: "internal error" }, 500);
	});
	const store = () => {
		if (!(source instanceof RepoStore))
			throw new RepoError("This hub's repo list cannot be changed");
		return source;
	};
	api.get("/", (c) =>
		c.json({
			repos: list().map((r) => ({
				name: r.name,
				path: r.path,
				url: r.url ?? "",
				deploy: r.deploy ?? "",
				signed: r.config !== undefined,
				version: r.config?.id,
				deployOn: r.config?.body?.deployOn?.id,
				proposal:
					source instanceof RepoStore ? source.proposal(r.name) : undefined,
				...(source instanceof RepoStore &&
					source.cloud(r.name) && { cloud: true }),
			})),
		}),
	);
	api.post("/", async (c) => {
		const b = await c.req.json().catch(() => ({}));
		const r = store().add(b?.config);
		relay.reposChanged();
		return c.json({ repo: r.name });
	});
	api.put("/:name", async (c) => {
		const b = await c.req.json().catch(() => ({}));
		const r = store().put(c.req.param("name"), b?.config, b?.version);
		relay.reposChanged();
		return c.json({ repo: r.name });
	});
	api.put("/:name/cloud", async (c) => {
		const b = await c.req.json().catch(() => ({}));
		if (typeof b?.cloud !== "boolean")
			throw new RepoError("cloud is true or false");
		const name = c.req.param("name");
		store().setCloud(name, b.cloud);
		relay.reposChanged();
		// An e2e job waiting for a runner may go to the cloud now.
		relay.onSchedulingChange?.();
		return c.json({ repo: name, cloud: b.cloud });
	});
	api.delete("/:name", (c) => {
		const name = c.req.param("name");
		if (!store().get(name)) throw new RepoError(`No repo named ${name}`);
		// Drafts first: stopped in between, the repo is still there to delete again.
		const cancelled = tickets?.cancelRepoDrafts(name) ?? [];
		store().remove(name);
		relay.repoDeleted(name);
		for (const id of cancelled) {
			relay.ticketChanged(id);
			const planner = tickets?.plannerOf(id);
			if (planner) relay.planned(planner);
		}
		relay.reposChanged();
		return c.json({ repo: name });
	});
	api.delete("/:name/proposal", (c) => {
		store().discard(c.req.param("name"));
		relay.reposChanged();
		return c.json({});
	});
	return api;
}

/**
 * The owner's concepts (FOX-138), owner-only under /admin. GET lists them
 * without their text, newest saved first; GET /:id has it all. PUT takes the
 * `rev` it was made from: 409 once another save came first. POST
 * /:id/archive and /:id/unarchive change only that (FOX-203), and the
 * /:id/goals routes one goal (FOX-215): neither needs a `rev`. /:id/tickets
 * are the tickets linked to it, /:id/versions what its saves replaced
 * (FOX-235).
 */
function conceptApi(
	store: ConceptStore,
	relay: Relay,
	tickets: TicketStore | undefined,
) {
	const api = new Hono();
	api.use("*", writeHeader);
	api.onError((e, c) =>
		e instanceof ConceptError
			? c.json({ error: e.message }, e.status)
			: c.json({ error: "internal error" }, 500),
	);
	api.get("/", (c) => c.json({ concepts: store.list() }));
	api.get("/:id", (c) =>
		c.json({ concept: store.get(Number(c.req.param("id"))) }),
	);
	api.post("/", async (c) => {
		const concept = store.add(await c.req.json().catch(() => ({})));
		relay.conceptsChanged();
		return c.json({ concept });
	});
	api.put("/:id", async (c) => {
		const b = await c.req.json().catch(() => ({}));
		const concept = store.save(Number(c.req.param("id")), b);
		relay.conceptsChanged();
		return c.json({ concept });
	});
	api.get("/:id/tickets", (c) => {
		const id = Number(c.req.param("id"));
		return c.json({
			tickets: tickets?.list().filter((t) => t.concept?.id === id) ?? [],
		});
	});
	api.get("/:id/versions", (c) =>
		c.json({ versions: store.versions(Number(c.req.param("id"))) }),
	);
	const changeGoal = (id: string, change: GoalChange) => {
		const concept = store.changeGoal(Number(id), change);
		relay.conceptsChanged();
		return { concept };
	};
	api.post("/:id/goals", async (c) => {
		const { text } = await c.req.json().catch(() => ({}));
		return c.json(changeGoal(c.req.param("id"), { action: "add", text }));
	});
	/** `{text}` rewords it, `{done}` ticks or unticks it. */
	api.put("/:id/goals/:goal", async (c) => {
		const { id, goal } = c.req.param();
		const { text, done } = await c.req.json().catch(() => ({}));
		return c.json(
			changeGoal(
				id,
				typeof done === "boolean"
					? { action: done ? "check" : "uncheck", goal }
					: { action: "edit", goal, text },
			),
		);
	});
	api.delete("/:id/goals/:goal", (c) => {
		const { id, goal } = c.req.param();
		return c.json(changeGoal(id, { action: "delete", goal }));
	});
	// FOX-272: a list or a concept carries no ref's text, only these do.
	api.get("/:id/refs/:ref", (c) => {
		const { id, ref } = c.req.param();
		return c.json({ ref: store.getRef(Number(id), ref) });
	});
	api.get("/:id/refs/:ref/versions", (c) => {
		const { id, ref } = c.req.param();
		return c.json({ versions: store.refVersions(Number(id), ref) });
	});
	const refsChanged = (id: string) => {
		relay.conceptsChanged();
		return { concept: store.get(Number(id)) };
	};
	api.post("/:id/refs", async (c) => {
		const id = c.req.param("id");
		store.addRef(Number(id), await c.req.json().catch(() => ({})));
		return c.json(refsChanged(id));
	});
	api.put("/:id/refs/:ref", async (c) => {
		const { id, ref } = c.req.param();
		store.saveRef(Number(id), ref, await c.req.json().catch(() => ({})));
		return c.json(refsChanged(id));
	});
	api.delete("/:id/refs/:ref", (c) => {
		const { id, ref } = c.req.param();
		store.removeRef(Number(id), ref);
		return c.json(refsChanged(id));
	});
	for (const action of ["archive", "unarchive"])
		api.post(`/:id/${action}`, (c) => {
			const concept = store.setArchived(
				Number(c.req.param("id")),
				action === "archive",
			);
			relay.conceptsChanged();
			return c.json({ concept });
		});
	api.delete("/:id", (c) => {
		store.remove(Number(c.req.param("id")));
		relay.conceptsChanged();
		return c.json({});
	});
	return api;
}

/**
 * Runner pairing, owner-only (under /admin like ticketApi). The trust in an
 * approval is /admin's own gate (owner + admin Access app), as for every
 * other /admin write; the owner compares the code with the runner's log.
 */
function runnerApi(relay: Relay) {
	const api = new Hono();
	api.use("*", writeHeader);
	api.onError((e, c) =>
		e instanceof RunnerError
			? c.json({ error: e.message }, 400)
			: c.json({ error: "internal error" }, 500),
	);
	api.get("/", async (c) => c.json(await relay.runners()));
	api.post("/:pub/approve", async (c) => {
		const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
		return c.json({
			runner: relay.approve(c.req.param("pub"), b.name),
		});
	});
	api.put("/:id/name", async (c) => {
		const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
		return c.json({ runner: relay.rename(c.req.param("id"), b.name) });
	});
	api.put("/order", async (c) => {
		const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
		return c.json({ order: relay.setOrder(b.order) });
	});
	api.put("/agent-order", async (c) => {
		const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
		return c.json({ agentOrder: relay.setAgentOrder(b.order) });
	});
	// FOX-303: a runner's Details, only what changed; all of it or nothing.
	api.put("/:id/settings", async (c) => {
		const b = await c.req.json().catch(() => ({}));
		relay.setSettings(c.req.param("id"), b ?? {});
		return c.json({ ok: true });
	});
	api.put("/:id/caps", async (c) => {
		const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
		return c.json({ caps: relay.setCaps(c.req.param("id"), b.caps) });
	});
	api.put("/:id/agents/:agent", async (c) => {
		const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
		return c.json({
			agent: relay.setAgent(c.req.param("id"), c.req.param("agent"), b),
		});
	});
	api.delete("/:pub", (c) => {
		relay.revoke(c.req.param("pub"));
		return c.json({ ok: true });
	});
	return api;
}

/**
 * The daily full test (FOX-70), owner-only under /admin: `GET` → the
 * settings (null until saved once), the listed repos' records, newest first; `PUT
 * {runner, time}` saves the settings (400 with the reason otherwise) and
 * re-arms the timer. `POST /:id/plan {session}` records the planner started
 * for a failed or flaky record (FOX-245; 400 with the reason when it cannot be).
 * `GET /places`: where each listed repo's tests would run now (`testPlaces`).
 */
function dailyApi(
	store: DailyStore,
	timer: DailyTimer,
	runners: RunnerStore,
	repos: () => readonly Repo[],
	places: () => RepoTests[],
) {
	const api = new Hono();
	api.use("*", writeHeader);
	api.onError((e, c) =>
		e instanceof DailyError
			? c.json({ error: e.message }, 400)
			: c.json({ error: "internal error" }, 500),
	);
	const listed = (repo: string) => repos().some((r) => r.name === repo);
	// The runners to pick from and to name records by (FOX-106).
	api.get("/", (c) =>
		c.json({
			settings: store.settings() ?? null,
			records: store.list().filter((r) => listed(r.repo)),
			runners: runners.all().map((r) => ({
				id: r.id,
				name: r.name,
				...(r.revokedAt && { revoked: true }),
			})),
		}),
	);
	api.get("/places", (c) => c.json({ places: places() }));
	api.put("/", async (c) => {
		const b = await c.req.json().catch(() => ({}));
		const settings = store.setSettings(b, (id) => runners.has(id));
		timer.arm();
		return c.json({ settings });
	});
	api.post("/:id/plan", async (c) => {
		const b = await c.req.json().catch(() => ({}));
		return c.json({ record: store.plan(Number(c.req.param("id")), b.session) });
	});
	return api;
}

/** The shared device list: the hub keeps and passes on what browsers signed, and changes none of it. */
function devicesApi(
	store: DeviceListStore,
	relay: Relay,
	signedBy: (kid: string) => SignedByDevice,
) {
	const api = new Hono();
	api.use("*", writeHeader);
	api.onError((e, c) =>
		e instanceof DeviceListError
			? c.json({ error: e.message }, e.status)
			: c.json({ error: "internal error" }, 500),
	);
	api.get("/", (c) => c.json({ lists: store.lists(), joins: store.joins() }));
	api.post("/", async (c) => {
		const { list } = await c.req.json().catch(() => ({}));
		relay.devicesChanged(await store.add(list));
		return c.json({ ok: true });
	});
	api.get("/:kid/signed", (c) => c.json(signedBy(c.req.param("kid"))));
	api.post("/joins", async (c) => {
		store.join(await c.req.json().catch(() => undefined));
		relay.devicesChanged();
		return c.json({ ok: true });
	});
	return api;
}

/**
 * The weekly check (FOX-261). PUT takes the settings the owner's device
 * signed (the runner checks the signature) and turns it on; POST /off turns
 * it off. The page has the runners from its own socket.
 */
function weeklyApi(timer: WeeklyTimer, runners: RunnerStore) {
	const api = new Hono();
	api.use("*", writeHeader);
	api.get("/", (c) => c.json(timer.state()));
	api.put("/", async (c) => {
		const { config } = await c.req.json().catch(() => ({}));
		const error = timer.save(config, (id) => runners.has(id));
		return error ? c.json({ error }, 400) : c.json(timer.state());
	});
	api.post("/off", (c) => {
		timer.turnOff();
		return c.json(timer.state());
	});
	return api;
}

/**
 * Owner-only JSON API (mounted under /admin, so requireAdmin applies).
 * Writes need `X-Fox: 1`: a cross-site form or fetch cannot set it
 * without a CORS preflight, which is never granted.
 */
function ticketApi(
	store: TicketStore,
	relay: Relay,
	reassigned: (id: number) => void,
	concepts: ConceptStore,
) {
	const api = new Hono();
	api.use("*", writeHeader);
	api.onError((e, c) =>
		e instanceof TicketError
			? c.json({ error: e.message }, 400)
			: c.json({ error: "internal error" }, 500),
	);
	const idOf = (raw: string) => {
		const id = parseTicketId(raw);
		if (id === undefined) throw new TicketError("bad id");
		return id;
	};
	const body = async (c: { req: { json(): Promise<unknown> } }) =>
		(await c.req.json().catch(() => {
			throw new TicketError("body must be JSON");
		})) as Record<string, unknown>;
	/**
	 * FOX-215: a ticket's concept with the goals and refs it names, the refs as
	 * its session reads them once approved; null = deleted since.
	 */
	const linkedConcept = (
		{ id, goals, refs = [] }: ConceptLink,
		approved: TicketRef[] | undefined,
	): LinkedConcept | null => {
		const c = concepts.find(id);
		if (!c) return null;
		return {
			id,
			title: c.title,
			goals: c.goals.filter((g) => goals.includes(g.id)),
			refs: (approved ?? c.refs.filter((r) => refs.includes(r.id))).map(
				({ id, title }) => ({ id, title }),
			),
		};
	};
	const changed = <T extends { id: number }>(t: T) => {
		relay.ticketChanged(t.id);
		return t;
	};

	api.get("/", (c) => c.json({ tickets: store.rows() }));
	api.get("/search", (c) => c.json(store.search(c.req.query("q"))));
	api.get("/followups", (c) => c.json({ followups: store.followupItems() }));
	// The page reads the open ticket again on every ticket's change; unchanged,
	// it is not sent again.
	api.get("/:id", etag(), (c) => {
		c.header("Cache-Control", "private, no-cache");
		const id = idOf(c.req.param("id"));
		const ticket = store.get(id);
		if (!ticket) return c.json({ error: `no ticket ${ticketRef(id)}` }, 404);
		return c.json({
			ticket,
			events: store.events(id),
			...(ticket.concept && {
				concept: linkedConcept(ticket.concept, store.refs(id)),
			}),
			...(ticket.answerImages && {
				answerImages: ticket.answerImages.map(({ at, where }) => ({
					at,
					where,
					images: store.answerImages(id, at),
				})),
			}),
			artifacts: store.shownArtifacts(ticket),
			fromFollowups: store.followupsInto(id),
		});
	});
	// FOX-340: a picture of the blocker or an artifact. Its address holds its
	// hash, so the browser never has to ask for it again.
	api.get("/:id/pictures/:hash", (c) => {
		const picture = store.picture(idOf(c.req.param("id")), c.req.param("hash"));
		if (!picture) return c.json({ error: "no such picture" }, 404);
		return c.body(picture.data, 200, {
			"Content-Type": picture.type,
			"Cache-Control": "private, max-age=31536000, immutable",
			"X-Content-Type-Options": "nosniff",
		});
	});
	api.post("/", async (c) =>
		c.json({ ticket: changed(store.create(await body(c), "user")) }, 201),
	);
	api.put("/:id", async (c) =>
		c.json({
			ticket: changed(
				store.edit(idOf(c.req.param("id")), await body(c), "user"),
			),
		}),
	);
	api.post("/:id/status", async (c) => {
		const b = await body(c);
		const note = typeof b.note === "string" ? b.note.slice(0, 2000) : undefined;
		const id = idOf(c.req.param("id"));
		const wasDraft = store.get(id)?.status === "draft";
		const ticket = changed(
			store.setStatusByUser(id, b.to as TicketStatus, note, b.authorization, {
				unmerged: b.unmerged === true,
				images: b.images,
			}),
		);
		// FOX-102: the runner it ran on cleans up after it; one offline does
		// so when it connects.
		if (ticket.status === "cancelled" && ticket.ranOn)
			relay.toRunner(ticket.ranOn, { t: "cancelled", ticket: ticket.id });
		// FOX-195: approved or cancelled: its planner may have nothing left to plan.
		const planner = wasDraft ? store.plannerOf(id) : undefined;
		if (planner) relay.planned(planner);
		return c.json({ ticket });
	});
	// FOX-65: the owner's signed reassign. The hub cannot check a device
	// signature, so the runner it names checks it first; the rest (ready,
	// the old runner offline, the target able to run it) is checked here
	// before and again after that round trip.
	api.post("/:id/reassign", async (c) => {
		const id = idOf(c.req.param("id"));
		const grant = (await body(c)).authorization;
		const t = store.get(id);
		if (!t) return c.json({ error: `no ticket ${ticketRef(id)}` }, 404);
		const to = store.reassignTarget(id, grant);
		const state = (r: RunnerId) => relay.runnerState(r);
		const why = reassignBlock(t, to, state);
		if (why) throw new TicketError(why);
		const bad = await relay.checkGrant(to, t, grant);
		if (bad) throw new TicketError(`Reassign refused: ${bad}`);
		const moved = changed(store.reassign(id, grant, state));
		reassigned(id);
		return c.json({ ticket: moved });
	});
	api.post("/:id/priority", async (c) => {
		const b = await body(c);
		return c.json({
			ticket: changed(
				store.setPriority(idOf(c.req.param("id")), b.priority, "user"),
			),
		});
	});
	// FOX-196: `{usd}`, null = back to what history says.
	api.post("/:id/booking", async (c) => {
		const b = await body(c);
		return c.json({
			ticket: changed(store.setBooking(idOf(c.req.param("id")), b.usd, "user")),
		});
	});
	api.post("/:id/depends", async (c) => {
		const b = await body(c);
		return c.json({
			ticket: changed(
				store.setDependsOn(idOf(c.req.param("id")), b.dependsOn, "user"),
			),
		});
	});
	api.post("/:id/manual", async (c) =>
		c.json({
			ticket: changed(
				store.addManualStep(idOf(c.req.param("id")), await body(c), "user"),
			),
		}),
	);
	api.post("/:id/manual/:mid", async (c) => {
		const b = await body(c);
		return c.json({
			ticket: changed(
				store.setManualStepDone(
					idOf(c.req.param("id")),
					c.req.param("mid"),
					b.done,
					"user",
				),
			),
		});
	});
	api.delete("/:id/manual/:mid", (c) =>
		c.json({
			ticket: changed(
				store.deleteManualStep(
					idOf(c.req.param("id")),
					c.req.param("mid"),
					"user",
				),
			),
		}),
	);
	api.post("/:id/followups/:fid", async (c) =>
		c.json({
			ticket: changed(
				store.setFollowup(
					idOf(c.req.param("id")),
					c.req.param("fid"),
					await body(c),
				),
			),
		}),
	);
	api.post("/:id/followups/:fid/plan", async (c) => {
		const b = await body(c);
		try {
			return c.json({
				ticket: changed(
					store.planFollowup(
						idOf(c.req.param("id")),
						c.req.param("fid"),
						b.session,
					),
				),
			});
		} catch (e) {
			// A refusal notes on the planner's loose drafts that they are untied.
			if (e instanceof TicketError)
				for (const id of e.touched) relay.ticketChanged(id);
			throw e;
		}
	});
	api.post("/:id/decisions/:did", async (c) => {
		const b = await body(c);
		if (b.review !== "accepted" && b.review !== "overruled")
			throw new TicketError("review is accepted or overruled");
		const note = typeof b.note === "string" ? b.note.slice(0, 2000) : undefined;
		return c.json({
			ticket: changed(
				store.reviewDecision(
					idOf(c.req.param("id")),
					c.req.param("did"),
					b.review,
					note,
					b.authorization,
				),
			),
		});
	});
	return api;
}

/**
 * A ticket op's answer as it goes to a runner (FOX-97): a ticket in it
 * (the answer itself, or `show`'s `ticket`) without its images (its blocker's too, FOX-176), which
 * only op `images` sends, so no answer outgrows MAX_FRAME.
 */
function leanResult(r: unknown): unknown {
	if (typeof r !== "object" || r === null) return r;
	const o = r as { ticket?: unknown };
	if ("acceptance" in o) return withoutImages(o as Ticket);
	if (typeof o.ticket === "object" && o.ticket !== null)
		return { ...o, ticket: withoutImages(o.ticket as Ticket) };
	return r;
}

/** The agent a runner op names (FOX-177), if any. */
function agentArg(args: Record<string, unknown>): string | undefined {
	return typeof args.agent === "string" ? args.agent : undefined;
}
