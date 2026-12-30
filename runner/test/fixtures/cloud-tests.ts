/**
 * FOX-322: a world for tickets' e2e in the Claude cloud (the daily test's:
 * daily-cloud.ts). A hub (hub.db file) whose repo list is the real
 * RepoStore, a NOVA (runs every ticket session, takes e2e) and a Rho whose env file has the cloud task's URL and
 * token; own homes, one bare `fox-sync` per repo whose fake `.fox/test-*`
 * note where they ran; and the fake cloud, a loopback stand-in for the task's
 * API trigger that pushes the result branch. Nothing leaves loopback.
 *
 * The interfaces FOX-322 leaves open are all here:
 * - the switch: `PUT /admin/api/repos/<name>/cloud {cloud}` and `cloud` on
 *   each repo of `GET /admin/api/repos`; on the page the checkbox
 *   `cloudSwitch(repo)` of the Tests tab's table, stored as soon as it is clicked;
 * - the env file: `DAILY_CLOUD_URL` and `DAILY_CLOUD_TOKEN`, no repo;
 * - the trigger's text: `Fire`;
 * - the result branch: `<suite>.tap` and `<suite>.exit` of each suite asked
 *   for, both for `claude/daily-…`, only e2e for `claude/test-…`;
 * - the script: `CLOUD_SCRIPT <repo> <commit> <branch> [file…]`, run from the
 *   directory that holds the clones.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type SigningKey,
	signAuthorization,
	signRepoConfig,
	type Ticket,
} from "@fox/shared";
import type { WebDirs } from "../../../hub/src/app.ts";
import { RepoStore } from "../../../hub/src/repos.ts";
import { RunnerStore } from "../../../hub/src/runners.ts";
import { TicketStore } from "../../../hub/src/tickets.ts";
import { controlSocket } from "../../src/paths.ts";
import { Runner } from "../../src/runner.ts";
import { serveOptions } from "../../src/serve-options.ts";
import { loadOrCreateRunnerKey } from "../../src/store.ts";
import { jwt, ownerHeaders } from "./access.ts";
import { agentApi } from "./agents.ts";
import { type AdminPage, openAdmin, pairInPage } from "./browser.ts";
import { SESSION_URL, TOKEN } from "./daily-cloud.ts";
import { devicesJson, type FinishWorld } from "./finish-world.ts";
import { startHub } from "./hub.ts";
import { runningOn, sessionInitLine, worktreeOf } from "./reassign.ts";
import { markerLines } from "./repo-world.ts";
import { FAKE_CLAUDE } from "./session-env.ts";
import { yieldCli } from "./test-yield.ts";
import { git, gitRepo, waitFor } from "./util.ts";

/** The label of a repo's switch in the Tests tab's table. */
export const cloudSwitch = (repo: string) => `Claude cloud: ${repo}`;
/** The script the cloud session runs. */
export const CLOUD_SCRIPT = fileURLToPath(
	new URL("../../../.claude/scripts/cloud/daily-test/run.sh", import.meta.url),
);
/** The fake e2e suites' files. */
export const E2E_FILES = ["one.e2e.ts", "two.e2e.ts"];

/** One trigger: a line `repo:`, `commit:`, `branch:`, then a `file:` for each file of a ticket's run. */
export interface Fire {
	text: string;
	/** The name of the repo's clone in the cloud: the last part of its Git URL. */
	repo: string;
	commit: string;
	branch: string;
	files: string[];
	/** a.txt at that commit, read from the canonical copy when fired. */
	snapshot: string;
}

const FIRE_TEXT =
	/^repo: (\S+)\ncommit: ([0-9a-f]{40})\nbranch: (claude\/(?:daily|test)-[0-9a-z-]+)((?:\nfile: .+)*)$/;

/** What the cloud does with a trigger: refuses it, or starts a session that pushes `files` (none: nothing). */
export type CloudAnswer =
	| { status: number; message: string }
	| { files?: Record<string, string> };

/** An e2e suite's result files: its TAP, with `lines` in it, and exit code. */
export const e2eResult = (
	pass: number,
	fail: number,
	lines: string[] = [],
) => ({
	"e2e.tap": [
		"TAP version 13",
		...lines,
		`# pass ${pass}`,
		`# fail ${fail}`,
		"",
	].join("\n"),
	"e2e.exit": `${fail ? 1 : 0}\n`,
});

/** A fake suite that notes each run in `marker` as "<repo> <kind> <a.txt> <arguments>". */
const fakeSuite = (repo: string, kind: string, marker: string) =>
	`#!/usr/bin/env bash
if [[ \${1:-} == --list ]]; then printf '%s\\n' ${E2E_FILES.join(" ")}; exit 0; fi
echo "${repo} ${kind} $(cat a.txt) $*" >> ${JSON.stringify(marker)}
echo "TAP version 13"
echo "ok 1 - ${kind} runs"
echo "# pass 1"
echo "# fail 0"
`;

/** Close it with `close()`. */
export async function cloudTestsWorld(o: {
	dir: string;
	repos: { name: string }[];
	web: WebDirs;
	/** From the trigger to a complete result. */
	timeoutMs?: number;
}) {
	const closers: (() => unknown)[] = [];
	const close = async () => {
		for (const c of closers.splice(0).reverse()) await c();
	};
	try {
		return { ...(await build(o, closers)), close };
	} catch (e) {
		await close();
		throw e;
	}
}
export type CloudTestsWorld = Awaited<ReturnType<typeof cloudTestsWorld>>;

async function build(
	o: Parameters<typeof cloudTestsWorld>[0],
	closers: (() => unknown)[],
) {
	const { dir } = o;
	await mkdir(dir, { recursive: true });
	const marker = join(dir, "ran.log");
	const deviceKey: SigningKey = await generateSigningKey();
	const db = join(dir, "hub.db");
	const repos = new RepoStore(db);
	closers.push(() => repos.close());
	/** Each repo's bare canonical copy, by name in the list. */
	const ups: Record<string, string> = {};
	for (const { name } of o.repos) {
		const seed = gitRepo(join(dir, `seed-${name}`), {
			"a.txt": "main\n",
			...Object.fromEntries(E2E_FILES.map((f) => [f, "\n"])),
			".fox/test-unit": fakeSuite(name, "unit", marker),
			".fox/test-e2e": fakeSuite(name, "e2e", marker),
		});
		ups[name] = join(dir, `${name}.git`);
		execFileSync("git", ["clone", "-q", "--bare", seed, ups[name]]);
		repos.add(
			await signRepoConfig(deviceKey, {
				name,
				path: `work/${name}`,
				url: ups[name],
				deploy: "",
			}),
		);
	}

	const fires: Fire[] = [];
	/** What the cloud does next; a test sets it. */
	const cloudDoes: { answer: (f: Fire) => CloudAnswer } = {
		answer: () => ({}),
	};
	const cloud: Server = createServer(async (req, res) => {
		let raw = "";
		for await (const c of req) raw += c;
		const { text = "" } = JSON.parse(raw || "{}") as { text?: string };
		const m = FIRE_TEXT.exec(text);
		const [, repo = "", commit = "", branch = "", rest = ""] = m ?? [];
		const up = Object.values(ups).find((u) => u.endsWith(`/${repo}.git`));
		let snapshot = "";
		try {
			snapshot = up ? git(up, "show", `${commit}:a.txt`) : "";
		} catch {}
		const fire: Fire = {
			text,
			repo,
			commit,
			branch,
			files: rest
				.split("\n")
				.filter(Boolean)
				.map((l) => l.slice("file: ".length)),
			snapshot,
		};
		fires.push(fire);
		const a = cloudDoes.answer(fire);
		const reply = (status: number, json: unknown) =>
			res
				.writeHead(status, { "Content-Type": "application/json" })
				.end(JSON.stringify(json));
		if ("status" in a)
			return reply(a.status, {
				type: "error",
				error: { type: "rate_limit_error", message: a.message },
			});
		if (a.files && up) {
			const session = gitRepo(join(dir, `session-${fires.length}`), a.files);
			git(session, "push", "-q", up, `HEAD:refs/heads/${branch}`);
		}
		reply(200, {
			type: "routine_fire",
			claude_code_session_id: "session_made_up",
			claude_code_session_url: SESSION_URL,
		});
	});
	await new Promise<void>((r) => cloud.listen(0, "127.0.0.1", r));
	closers.push(() => {
		cloud.closeAllConnections();
		cloud.close();
	});

	const runners = new RunnerStore(db);
	const tickets = new TicketStore(db, undefined, repos);
	const hub = await startHub({
		web: o.web,
		runners,
		tickets,
		repos,
		scheduleMs: 100,
		offlineGraceMs: 0,
		log: () => {},
	});
	closers.push(() => {
		hub.made.close();
		(hub.server as Server).closeAllConnections();
		hub.server.close();
	});

	/** The last ticket with a session. */
	let last: number | undefined;
	const pathsOf = (id: string) => ({
		configDir: join(dir, `${id}-config`),
		stateDir: join(dir, id),
	});
	/** The Rho's log lines. */
	const log: string[] = [];
	for (const [id, name] of [
		["nova", "NOVA"],
		["rho", "Rho"],
	]) {
		const paths = pathsOf(id);
		await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
		await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
		await writeFile(
			join(paths.configDir, "devices.json"),
			devicesJson([deviceKey]),
			{ mode: 0o600 },
		);
		const home = join(dir, `${id}-home`);
		await mkdir(join(home, "work"), { recursive: true });
		for (const r of o.repos) {
			const at = join(home, "work", r.name);
			git(dir, "clone", "-q", "-o", "fox-sync", ups[r.name], at);
		}
		runners.add((await loadOrCreateRunnerKey(paths.configDir)).pub, name, id);
		const { port } = cloud.address() as AddressInfo;
		const runner = new Runner({
			// As `serve` reads them from the runner's env file.
			...serveOptions({
				home,
				env: {
					HUB_URL: "ws://127.0.0.1/unused",
					CF_ACCESS_CLIENT_ID: "id",
					CF_ACCESS_CLIENT_SECRET: "secret",
					...(id === "rho" && {
						DAILY_CLOUD_URL: `http://127.0.0.1:${port}/routines/made-up/fire`,
						DAILY_CLOUD_TOKEN: TOKEN,
					}),
				},
			}),
			app: undefined,
			paths,
			home,
			hubUrl: `${hub.base}/runner/ws`,
			hubHeaders: async () => ({
				"Cf-Access-Jwt-Assertion": await jwt(
					{ common_name: "runner.access" },
					"aud-runner",
				),
			}),
			claude: { bin: process.execPath, prefixArgs: [FAKE_CLAUDE] },
			selfCheckIntervalMs: 150,
			quotaProbeIdleMs: 3_600_000,
			testWaitMs: 60_000,
			dailyCloudPollMs: 100,
			dailyCloudTimeoutMs: o.timeoutMs ?? 60_000,
			log: (m) => {
				if (id === "rho") log.push(m);
				if (process.env.FOX_E2E_LOG) console.error(`[${id}] ${m}`);
			},
		});
		closers.push(async () => {
			await runner.stop();
			// The hub still reads its stores as the socket closes.
			await waitFor(() => !hub.relay.connOf(id), `${id} offline`);
		});
		await runner.start();
		await waitFor(
			() => hub.relay.runnerState(id).autoStart !== undefined,
			`${id} online and reported`,
		);
	}
	runners.setOrder(["nova", "rho"]);
	hub.relay.setLimits({ nova: 5 });

	const listed = async () => {
		const r = await agentApi<{
			repos: ({ name: string } & Record<string, unknown>)[];
		}>(hub.http, "GET", "/repos");
		assert.equal(r.status, 200, JSON.stringify(r.json));
		return r.json.repos;
	};

	return {
		db,
		fires,
		cloudDoes,
		log,
		tickets,
		deviceKey,
		/** The repos as the page gets them. */
		listed,
		/** The owner turns `repo`'s switch on or off. */
		async setCloud(repo: string, cloud: boolean) {
			const path = `/repos/${encodeURIComponent(repo)}/cloud`;
			const put = await agentApi(hub.http, "PUT", path, { cloud });
			assert.equal(put.status, 200, JSON.stringify(put.json));
			const r = (await listed()).find((x) => x.name === repo);
			assert.equal(Boolean(r?.cloud), cloud, `${repo}'s switch`);
		},
		/** The runs of `repo`'s scripts on a runner: "<repo> <kind> <a.txt> <arguments>". */
		ran: async (repo: string) =>
			(await markerLines(marker)).filter((l) => l.startsWith(`${repo} `)),
		/** A page paired with NOVA. */
		async page(): Promise<AdminPage> {
			const admin = await openAdmin(hub.http, ownerHeaders);
			closers.push(() => admin.context.close());
			await pairInPage(
				admin.page,
				controlSocket(pathsOf("nova")),
				"Playwright",
				"nova",
			);
			await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
			return admin;
		},
		/**
		 * A ticket of `repo` running on NOVA (the last one is cancelled: more at
		 * once would wait at the quota estimate), its worktree's a.txt changed to
		 * `a` (not committed); `cli` is `fox-runner ticket …` as its session
		 * runs it.
		 */
		async ticketSession(repo: string, a: string) {
			if (last) tickets.setStatusByUser(last, "cancelled");
			const { id } = tickets.create(
				{ title: a, repo, story: `${a}.`, acceptance: ["do it"] },
				"user",
			);
			last = id;
			const ticket = () => tickets.get(id) as Ticket;
			tickets.setStatusByUser(
				id,
				"ready",
				undefined,
				await signAuthorization(deviceKey, ticket()),
			);
			const w = {
				tickets,
				paths: { nova: pathsOf("nova") },
			} as unknown as FinishWorld;
			const sid = await runningOn(w, id, "nova");
			const env = (await sessionInitLine(w, "nova", sid)).foxEnv;
			const wt = worktreeOf(w, "nova", sid);
			await waitFor(() => existsSync(join(wt, "a.txt")), `worktree of ${sid}`);
			await writeFile(join(wt, "a.txt"), `${a}\n`);
			return {
				id,
				ticket,
				async cli(...args: string[]) {
					const { res: json, ...r } = await yieldCli(env, args);
					return { ...r, json };
				},
			};
		},
	};
}
