import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
	generateSigningKey,
	importPublicKey,
	signWeeklyConfig,
} from "@fox/shared";
import { WEEKLY_PROMPT } from "../src/manager.ts";
import { WEEKLY_MIN_MS, WeeklyChecks } from "../src/runner/weekly-checks.ts";
import type { Runner } from "../src/runner.ts";
import { gitRepo } from "./fixtures/util.ts";

const key = await generateSigningKey();
const pub = await importPublicKey(key.pub);
const S = { runner: "nova", day: 0, time: "03:00", repos: ["fox"] };
const config = await signWeeklyConfig(key, S);

const dirs: string[] = [];
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true }))));

/** WeeklyChecks on a stand-in runner that notes what it opens and reports. */
async function world() {
	const dir = await mkdtemp(join(tmpdir(), "fox-weekly-"));
	dirs.push(dir);
	gitRepo(join(dir, "fox"));
	const x = {
		dir,
		now: 1e12,
		quota: true,
		createError: "",
		created: [] as { cwd: string; prompt: string; opts: unknown }[],
		reports: [] as Record<string, unknown>[],
		closed: [] as string[],
	};
	const runner = {
		id: "nova",
		restarting: false,
		o: { now: () => x.now },
		log: () => {},
		keyOf: (kid: string) => (kid === key.kid ? pub : undefined),
		agents: { agentOrThrow: () => ({ id: "claude" }) },
		quotaWatch: { quotaOk: () => x.quota },
		repos: {
			list: [
				{ name: "fox", path: "work/fox" },
				{ name: "other-repo", path: "work/other-repo" },
			],
			cloneProblem: async () => undefined,
			dir: (name: string) => join(dir, name),
		},
		sandbox: { problem: async () => undefined },
		sessions: {
			create: async (cwd: string, prompt: string, opts: unknown) => {
				if (x.createError) throw new Error(x.createError);
				x.created.push({ cwd, prompt, opts });
				return `s${x.created.length}`;
			},
			isWeekly: async (id: string) => id !== "plain",
		},
		closings: {
			closePlanned: async (id: string) => {
				x.closed.push(id);
			},
		},
		broadcast: async () => {},
		whenHub: (f: () => Promise<unknown>) => f(),
		ticketCall: async (
			_: unknown,
			_session: string,
			_op: string,
			args: Record<string, unknown>,
		) => {
			x.reports.push(args);
		},
	} as unknown as Runner;
	const start = async () => {
		const c = new WeeklyChecks(runner);
		await c.open(dir);
		return c;
	};
	let checks = await start();
	/** Asks for a check; what the runner reported back. */
	const ask = async (repo = "fox", grant: unknown = config) => {
		const n = x.reports.length;
		await checks.check(repo, grant);
		while (x.reports.length === n) await new Promise((r) => setImmediate(r));
		return x.reports[n];
	};
	const restart = async () => {
		checks = await start();
	};
	const turnEnded = (id: string, event: unknown) => checks.turnEnded(id, event);
	return Object.assign(x, { ask, restart, turnEnded });
}

describe("WeeklyChecks (FOX-261)", () => {
	test("signed settings open a planner on the repo with the runner's own prompt", async () => {
		const w = await world();
		assert.deepEqual(await w.ask(), { repo: "fox", session: "s1" });
		const [c] = w.created;
		assert.equal(c.cwd, join(w.dir, "fox"));
		assert.equal(c.prompt, WEEKLY_PROMPT);
		const { planner, weekly } = c.opts as Record<string, unknown>;
		assert.deepEqual({ planner, weekly }, { planner: true, weekly: true });
	});

	test("refused, opening nothing: unsigned, altered, another runner's, an unsigned repo, no quota", async () => {
		const w = await world();
		const { sig: _, ...unsigned } = config;
		const altered = {
			...config,
			body: { ...config.body, repos: ["fox", "other-repo"] },
		};
		const rho = await signWeeklyConfig(key, { ...S, runner: "rho" });
		for (const [repo, grant, why] of [
			["fox", unsigned, /not signed/],
			["other-repo", altered, /signature/],
			["fox", rho, /another runner/],
			["other-repo", config, /not among/],
		] as const)
			assert.match(String((await w.ask(repo, grant)).error), why);
		w.quota = false;
		assert.match(String((await w.ask()).error), /quota/);
		assert.equal(w.created.length, 0);
		w.quota = true;
		assert.equal((await w.ask()).session, "s1", "refusals use up no week");
	});

	test("at most once a week per repo, across a restart", async () => {
		const w = await world();
		const [a, b] = await Promise.all([w.ask(), w.ask()]);
		assert.equal(w.created.length, 1, JSON.stringify([a, b]));
		await w.restart();
		w.now += WEEKLY_MIN_MS - 1;
		assert.match(String((await w.ask()).error), /less than a week/);
		w.now += 1;
		assert.ok((await w.ask()).session);
	});

	test("a check that could not open does not use up the week", async () => {
		const w = await world();
		w.createError = "no claude";
		assert.equal((await w.ask()).error, "no claude");
		w.createError = "";
		await w.restart();
		assert.ok((await w.ask()).session);
	});

	test("a check's claude is closed once a turn ended well, never another session's", async () => {
		const w = await world();
		await w.turnEnded("plain", { subtype: "success" });
		await w.turnEnded("s1", { subtype: "error_during_execution" });
		assert.deepEqual(w.closed, []);
		await w.turnEnded("s1", { subtype: "success" });
		assert.deepEqual(w.closed, ["s1"]);
	});
});
