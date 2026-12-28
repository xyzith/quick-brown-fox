import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
	DAILY_SUITES,
	type DailyPart,
	type DailyResult,
	httpsUrl,
} from "@fox/shared";
import { deleteSyncBranch } from "./accept.ts";
import { broken, type DailyRun, dailyCommit, dailyPart, git } from "./daily.ts";
import { SYNC_REMOTE } from "./sync.ts";
import { testResult } from "./ticket-run.ts";

/** The Claude cloud task that runs one repo's daily test (FOX-278), from this runner's env file. */
export interface DailyCloud {
	/** The repo's name in the hub's list. */
	repo: string;
	/** The task's API trigger. */
	url: string;
	/** The trigger's bearer token: never in a record, a frame or a log. */
	token: string;
}

/** From the trigger to the result branch: setup, unit and e2e on a small machine. */
const DAILY_CLOUD_TIMEOUT_MS = 120 * 60_000;
const POLL_MS = 30_000;
/** What the cloud script pushes once both suites ran (`.claude/scripts/cloud/daily-test/run.sh`). */
const FILES = DAILY_SUITES.flatMap((s) => [`${s}.tap`, `${s}.exit`]);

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

/** The result on `ref`: both suites, or why there is none. */
async function readResult(
	top: string,
	ref: string,
): Promise<{ unit: DailyPart; e2e: DailyPart } | string> {
	const read = (f: string) => git(top, "show", `${ref}:${f}`);
	const names = (await git(top, "ls-tree", "--name-only", ref)).split("\n");
	if (names.includes("setup.log"))
		return `The cloud session could not prepare the tests:\n${(await read("setup.log")).slice(-3000)}`;
	const missing = FILES.filter((f) => !names.includes(f));
	if (missing.length)
		return `The cloud result is incomplete: no ${missing.join(", ")}`;
	const part = async (
		kind: (typeof DAILY_SUITES)[number],
	): Promise<DailyPart> => {
		const code = await read(`${kind}.exit`);
		if (!/^\d{1,3}$/.test(code))
			throw new Error(`${kind}.exit is not an exit code`);
		return dailyPart(testResult(await read(`${kind}.tap`), Number(code)));
	};
	return { unit: await part("unit"), e2e: await part("e2e") };
}

/**
 * The daily full test of a repo with a Claude cloud task (FOX-278): starts
 * the task with main's commit and a branch name made for this run, waits
 * for that branch on fox-sync, reads the suites' output from it and deletes
 * it. No test runs here. A task that did not start, or gave no complete
 * result within `timeoutMs`, is two failed parts with why: never a pass,
 * and nothing runs here instead.
 */
export async function runDailyCloud(
	repoDir: string,
	cloud: DailyCloud,
	opts: {
		last?: string;
		timeoutMs?: number;
		pollMs?: number;
		log: (m: string) => void;
	},
): Promise<DailyRun> {
	const { log, timeoutMs = DAILY_CLOUD_TIMEOUT_MS } = opts;
	const repo = cloud.repo;
	const at = await dailyCommit(repoDir, repo, opts.last);
	if ("ran" in at)
		return at.ran ? { ran: true, result: { ...at.result, cloud: {} } } : at;
	const { top, commit } = at;
	const id = `${commit.slice(0, 8)}-${randomBytes(4).toString("hex")}`;
	const branch = `claude/daily-${id}`;
	const done = (
		parts: Pick<DailyResult, "unit" | "e2e">,
		url?: string,
	): DailyRun => ({
		ran: true,
		result: { repo, commit, ...parts, cloud: { ...(url && { url }) } },
	});
	const didNotRun = (why: string, url?: string) => {
		log(why.split("\n")[0]);
		const part = broken(url ? `${why}\nCloud session: ${url}` : why);
		return done({ unit: part, e2e: part }, url);
	};

	const until = performance.now() + timeoutMs;
	let url: string | undefined;
	try {
		url = await fire(cloud, `commit: ${commit}\nbranch: ${branch}`);
	} catch (e) {
		return didNotRun(
			`The Claude cloud task did not start: ${(e as Error).message}`,
		);
	}
	log(`sent to the Claude cloud${url ? ` (${url})` : ""}, result on ${branch}`);

	const remote = `refs/heads/${branch}`;
	const ref = `refs/fox/daily/${id}`;
	let problem = "";
	while (performance.now() < until) {
		await sleep(opts.pollMs ?? POLL_MS, undefined, { ref: false });
		try {
			if (!(await git(top, "ls-remote", SYNC_REMOTE, remote))) continue;
			await git(top, "fetch", "-q", SYNC_REMOTE, `+${remote}:${ref}`);
		} catch (e) {
			// The network may be back before the limit.
			problem = (e as Error).message;
			continue;
		}
		try {
			const r = await readResult(top, ref).catch(
				(e: Error) => `The cloud result cannot be read: ${e.message}`,
			);
			return typeof r === "string" ? didNotRun(r, url) : done(r, url);
		} finally {
			await git(top, "update-ref", "-d", ref).catch(() => {});
			const why = await deleteSyncBranch(top, branch);
			if (why) log(`deleting ${branch} on ${SYNC_REMOTE} failed: ${why}`);
		}
	}
	return didNotRun(
		`No result from the Claude cloud within the time limit (${Math.round(timeoutMs / 60_000)} min)${problem && `; last error: ${problem}`}`,
		url,
	);
}
