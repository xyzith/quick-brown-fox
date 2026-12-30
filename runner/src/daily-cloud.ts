import { randomBytes } from "node:crypto";
import { normalize } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	DAILY_SUITES,
	type DailyCloudRun,
	type DailyResult,
	httpsUrl,
	type TestKind,
} from "@fox/shared";
import { deleteSyncBranch } from "./accept.ts";
import { broken, type DailyRun, dailyCommit, dailyPart, git } from "./daily.ts";
import { SYNC_REMOTE } from "./sync.ts";
import { type TestJobSpec, withTestRef } from "./test-job.ts";
import { type TestRunResult, testResult } from "./ticket-run.ts";

/**
 * The Claude cloud task that runs tests (FOX-278), from this runner's env
 * file: one for every repo (FOX-322), told in the trigger which one to test.
 */
export interface DailyCloud {
	/** The task's API trigger. */
	url: string;
	/** The trigger's bearer token: never in a record, a frame or a log. */
	token: string;
}

/** From the trigger to the result branch: setup, unit and e2e on a small machine. */
const DAILY_CLOUD_TIMEOUT_MS = 120 * 60_000;
const POLL_MS = 30_000;
/** The hub keeps 2000 characters of a job's error: the cause and the session's URL must fit. */
const SETUP_TAIL = 1500;

/**
 * Starts the cloud task, once: the trigger has no idempotency key, so a try
 * that failed is never repeated. Answers the session's URL if the API gave
 * one; throws with why, the token taken out.
 */
async function fire(
	{ url, token }: DailyCloud,
	text: string,
): Promise<string | undefined> {
	// The token goes before the cut, which could leave a part of it.
	const safe = (m: string) => m.replaceAll(token, "[token]").slice(0, 500);
	try {
		const res = await fetch(url, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"anthropic-version": "2026-10-21",
				"content-type": "application/json",
			},
			body: JSON.stringify({ text }),
			redirect: "error",
			signal: AbortSignal.timeout(60_000),
		});
		const body = await res.text();
		let json: {
			claude_code_session_url?: unknown;
			error?: { message?: unknown };
		} | null = null;
		try {
			json = JSON.parse(body);
		} catch {}
		if (!res.ok)
			throw new Error(`HTTP ${res.status}: ${json?.error?.message ?? body}`);
		return httpsUrl(json?.claude_code_session_url);
	} catch (e) {
		const { message, cause } = e as Error;
		const why = cause instanceof Error ? `: ${cause.message}` : "";
		throw new Error(safe(`${message}${why}`));
	}
}

/** One suite's whole output and exit code. */
interface Suite {
	out: string;
	code: number;
}

/** A suite's result; the cloud script's exit code 124 says it stopped it at its time limit. */
export const suiteResult = (
	{ out, code }: Suite,
	ticket?: number,
	files?: string[],
) => testResult(out, code, ticket, code === 124, files);

/**
 * The result of `kinds` on `ref`, as the cloud script pushed it
 * (`.claude/scripts/cloud/daily-test/run.sh`), or why there is none.
 */
async function readResult(
	top: string,
	ref: string,
	kinds: readonly TestKind[],
): Promise<Map<TestKind, Suite> | string> {
	const read = (f: string) => git(top, "show", `${ref}:${f}`);
	const names = (await git(top, "ls-tree", "--name-only", ref)).split("\n");
	if (names.includes("setup.log"))
		return `The cloud session could not prepare the tests:\n${(await read("setup.log")).slice(-SETUP_TAIL)}`;
	const missing = kinds
		.flatMap((k) => [`${k}.tap`, `${k}.exit`])
		.filter((f) => !names.includes(f));
	if (missing.length)
		return `The cloud result is incomplete: no ${missing.join(", ")}`;
	const suites = new Map<TestKind, Suite>();
	for (const kind of kinds) {
		const code = await read(`${kind}.exit`);
		if (!/^\d{1,3}$/.test(code))
			throw new Error(`${kind}.exit is not an exit code`);
		suites.set(kind, { out: await read(`${kind}.tap`), code: Number(code) });
	}
	return suites;
}

/** One repo's way to the cloud task. */
export interface CloudRun {
	task: DailyCloud;
	/** Reads the repo's Git URL, which only its signed settings at the hub have. */
	gitUrl: () => Promise<string>;
	/** How long it waits, how often it looks; tests shorten both. */
	timeoutMs?: number;
	pollMs?: number;
	log: (m: string) => void;
}

/**
 * Starts the task once for `commit`, which fox-sync has, in full (daily) or
 * only the e2e `files` (a ticket's), with a branch name made for this run;
 * waits for that branch on fox-sync, reads the suites from it and deletes
 * it. No test runs here. A task that did not start, or gave no complete
 * result within the time limit, is `why` (and the session's `url`, if known).
 */
async function runInCloud(
	top: string,
	{
		task,
		gitUrl,
		log,
		pollMs = POLL_MS,
		timeoutMs = DAILY_CLOUD_TIMEOUT_MS,
	}: CloudRun,
	commit: string,
	files?: readonly string[],
): Promise<
	{ url?: string } & ({ suites: Map<TestKind, Suite> } | { why: string })
> {
	const id = `${commit.slice(0, 8)}-${randomBytes(4).toString("hex")}`;
	const branch = `claude/${files ? "test" : "daily"}-${id}`;
	let url: string | undefined;
	const didNotRun = (reason: string) => {
		log(reason.split("\n")[0]);
		const why = url ? `${reason}\nCloud session: ${url}` : reason;
		return { why, url };
	};
	const until = performance.now() + timeoutMs;
	try {
		url = await fire(
			task,
			[
				`repo: ${cloudRepoName(await gitUrl())}`,
				`commit: ${commit}`,
				`branch: ${branch}`,
				...(files ?? []).map((f) => `file: ${f}`),
			].join("\n"),
		);
	} catch (e) {
		return didNotRun(
			`The Claude cloud task did not start: ${(e as Error).message}`,
		);
	}
	log(`sent to the Claude cloud${url ? ` (${url})` : ""}, result on ${branch}`);

	const kinds = files ? (["e2e"] as const) : DAILY_SUITES;
	const remote = `refs/heads/${branch}`;
	const ref = `refs/fox/cloud/${id}`;
	let problem = "";
	while (performance.now() < until) {
		await sleep(pollMs, undefined, { ref: false });
		try {
			if (!(await git(top, "ls-remote", SYNC_REMOTE, remote))) continue;
			await git(top, "fetch", "-q", SYNC_REMOTE, `+${remote}:${ref}`);
		} catch (e) {
			// The network may be back before the limit.
			problem = (e as Error).message;
			continue;
		}
		try {
			const r = await readResult(top, ref, kinds).catch(
				(e: Error) => `The cloud result cannot be read: ${e.message}`,
			);
			return typeof r === "string" ? didNotRun(r) : { suites: r, url };
		} finally {
			await git(top, "update-ref", "-d", ref).catch(() => {});
			const why = await deleteSyncBranch(top, branch);
			if (why) log(`deleting ${branch} on ${SYNC_REMOTE} failed: ${why}`);
		}
	}
	return didNotRun(
		`No result from the Claude cloud within the time limit (${Math.round(timeoutMs / 60_000)} min)${problem && `; last error: ${problem}`}`,
	);
}

/**
 * The repo's directory in the cloud session, which clones it by its Git
 * URL: the URL's last part (its name in the hub's list may differ).
 */
export function cloudRepoName(url: string): string {
	const last = /([^/:]+?)(?:\.git)?\/*$/.exec(url)?.[1];
	if (!last || !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(last))
		throw new Error("its Git URL has no repo name the Claude cloud can use");
	return last;
}

/**
 * The daily full test of a repo that runs in the Claude cloud (FOX-278):
 * main's commit, both suites. No result is two failed parts with why:
 * never a pass, and nothing runs here instead.
 */
export async function runDailyCloud(
	repoDir: string,
	name: string,
	cloud: CloudRun,
	last?: string,
): Promise<DailyRun> {
	const at = await dailyCommit(repoDir, name, last);
	if ("ran" in at)
		return at.ran ? { ran: true, result: { ...at.result, cloud: {} } } : at;
	const { top, commit } = at;
	const r = await runInCloud(top, cloud, commit);
	const part = (kind: TestKind) => {
		if ("why" in r) return broken(r.why);
		return dailyPart(suiteResult(r.suites.get(kind) as Suite));
	};
	const result: DailyResult = {
		repo: name,
		commit,
		unit: part("unit"),
		e2e: part("e2e"),
		cloud: { url: r.url },
	};
	return { ran: true, result };
}

/**
 * A ticket's e2e files on its snapshot, in the Claude cloud (FOX-322). The
 * job's ref on fox-sync must name the job's commit; it stays there until
 * the result is in, since the cloud session fetches it. Throws with why
 * when there is no complete result.
 */
export async function runTestJobInCloud(
	top: string,
	cloud: CloudRun,
	j: TestJobSpec,
): Promise<TestRunResult & { cloud: DailyCloudRun }> {
	return withTestRef(top, j, async () => {
		const files = [...new Set((j.files ?? []).map((f) => normalize(f)))];
		if (j.kind !== "e2e" || !files.length)
			throw new Error(
				"only an e2e run of named files goes to the Claude cloud",
			);
		for (const f of files) {
			// What the task's prompt and script refuse without an answer.
			if (/^[-/]|^\.\.(\/|$)|['\p{Cc}]/u.test(f))
				throw new Error(`--file ${f}: not a path the Claude cloud can take`);
			await git(top, "cat-file", "-e", `${j.commit}:${f}`).catch(() => {
				throw new Error(`--file ${f}: does not exist; no tests were run`);
			});
		}
		const r = await runInCloud(top, cloud, j.commit, files);
		if ("why" in r) throw new Error(r.why);
		const suite = r.suites.get("e2e") as Suite;
		return { ...suiteResult(suite, j.ticket, files), cloud: { url: r.url } };
	});
}
