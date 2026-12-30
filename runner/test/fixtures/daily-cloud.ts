/**
 * FOX-278: a world for the daily test in the Claude cloud. A hub (hub.db
 * file, a clock the test moves) with a NOVA (the runner the owner chose) and
 * a Rho, own homes, one bare `fox-sync` per listed repo whose fake
 * `.fox/test-*` note where they ran; and a fake cloud: a loopback HTTP server
 * that answers the routine's fire and plays its session, pushing the result
 * branch to the canonical copy. Nothing leaves loopback.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
	type DailyRecord,
	generateSigningKey,
	hhmm,
	type Repo,
	signRepoConfig,
} from "@fox/shared";
import type { WebDirs } from "../../../hub/src/app.ts";
import { DailyStore } from "../../../hub/src/daily.ts";
import { RepoStore } from "../../../hub/src/repos.ts";
import { RunnerStore } from "../../../hub/src/runners.ts";
import { TicketStore } from "../../../hub/src/tickets.ts";
import { controlSocket } from "../../src/paths.ts";
import { Runner } from "../../src/runner.ts";
import { serveOptions } from "../../src/serve-options.ts";
import { loadOrCreateRunnerKey } from "../../src/store.ts";
import { jwt, ownerHeaders } from "./access.ts";
import { type AdminPage, openAdmin, pairInPage } from "./browser.ts";
import { devicesJson } from "./finish-world.ts";
import { startHub } from "./hub.ts";
import { FAKE_CLAUDE } from "./session-env.ts";
import { git, gitRepo, waitFor } from "./util.ts";

/** The routine's made-up token: 86 characters with no repeating part. */
export const TOKEN = createHash("sha512")
	.update("made-up trigger token")
	.digest("base64url");
export const SESSION_URL = "https://claude.ai/code/session_made_up";

/** What the fake cloud does with a fire: refuse it, or start a session that pushes `files` (none: pushes nothing). */
export type CloudPlan =
	| { status: number; error: { type: string; message: string } }
	| { files?: Record<string, string> };

export interface Fire {
	method?: string;
	headers: Record<string, string | string[] | undefined>;
	body: { text?: string };
	/** From the text; "" when it is not the agreed three lines. */
	repo: string;
	commit: string;
	branch: string;
}

/** The agreed fire text: exactly these three lines. */
const FIRE_TEXT =
	/^repo: (\S+)\ncommit: ([0-9a-f]{40})\nbranch: (claude\/daily-[0-9a-z-]+)$/;

/** One commit with exactly `files`, pushed to `branch` of the bare repo `up`. */
function pushResult(
	dir: string,
	up: string,
	branch: string,
	files: Record<string, string>,
) {
	gitRepo(dir, files);
	git(dir, "push", "-q", up, `HEAD:refs/heads/${branch}`);
}

/** The bare canonical copy of a repo whose fake suites note each run in `marker`. */
function canonicalRepo(dir: string, name: string, marker: string) {
	const suite = (kind: string) =>
		[
			"#!/usr/bin/env bash",
			`echo "${name} ${kind} $(pwd) $(git rev-parse HEAD)" >> ${JSON.stringify(marker)}`,
			`echo "ok 1 - ${kind} runs"`,
			'echo "# pass 1"',
			'echo "# fail 0"',
			"",
		].join("\n");
	const seed = gitRepo(join(dir, `seed-${name}`), {
		"a.txt": `${name}\n`,
		".fox/test-unit": suite("unit"),
		".fox/test-e2e": suite("e2e"),
	});
	const up = join(dir, `${name}.git`);
	execFileSync("git", ["clone", "-q", "--bare", seed, up]);
	return up;
}

/**
 * The world: `names` are the listed repos, the first one is switched to the
 * cloud, the Rho has the cloud task, NOVA is the chosen runner. Only the Rho is started,
 * NOVA too with `nova`. Close it with `close()`.
 */
export async function dailyCloudWorld(o: {
	dir: string;
	plan: CloudPlan;
	names?: string[];
	nova?: boolean;
	web?: WebDirs;
	timeoutMs?: number;
}) {
	const { dir, names = ["fox"] } = o;
	await mkdir(dir, { recursive: true });
	const marker = join(dir, "ran.log");
	const ups = Object.fromEntries(
		names.map((name) => [name, canonicalRepo(dir, name, marker)]),
	);
	const up = ups[names[0]];
	// As the hub pushes it to runners: no Git URL.
	const repos: Repo[] = names.map((name) => ({ name, path: `work/${name}` }));

	const fires: Fire[] = [];
	const cloud: Server = createServer(async (req, res) => {
		let raw = "";
		for await (const c of req) raw += c;
		const body = JSON.parse(raw || "{}");
		const m = FIRE_TEXT.exec(body.text ?? "");
		const fire: Fire = {
			method: req.method,
			headers: req.headers,
			body,
			repo: m?.[1] ?? "",
			commit: m?.[2] ?? "",
			branch: m?.[3] ?? "",
		};
		fires.push(fire);
		const answer = (status: number, json: unknown) =>
			res
				.writeHead(status, { "Content-Type": "application/json" })
				.end(JSON.stringify(json));
		if ("error" in o.plan)
			return answer(o.plan.status, { type: "error", error: o.plan.error });
		if (o.plan.files && m)
			pushResult(
				join(dir, `session-${fires.length}`),
				up,
				fire.branch,
				o.plan.files,
			);
		answer(200, {
			type: "routine_fire",
			claude_code_session_id: "session_made_up",
			claude_code_session_url: SESSION_URL,
		});
	});
	await new Promise<void>((r) => cloud.listen(0, "127.0.0.1", r));

	const db = join(dir, "hub.db");
	const runners = new RunnerStore(db);
	const listed = new RepoStore(db);
	const key = await generateSigningKey();
	for (const { name, path } of repos)
		listed.add(
			await signRepoConfig(key, { name, path, url: ups[name], deploy: "" }),
		);
	listed.setCloud(names[0], true);
	const tickets = new TicketStore(db, undefined, listed);
	const daily = new DailyStore(db);
	/** How far the hub's clock is ahead of the real one. */
	let skew = 0;
	const now = () => Date.now() + skew;
	const hub = await startHub({
		...(o.web && { web: o.web }),
		runners,
		tickets,
		daily,
		repos: listed,
		dailyMs: 100,
		now,
		log: () => {},
	});

	const live: Runner[] = [];
	/** The Rho's log lines. */
	const log: string[] = [];
	const pathsOf = (id: string) => ({
		configDir: join(dir, `${id}-config`),
		stateDir: join(dir, id),
	});
	async function addRunner(id: "nova" | "rho", name: string, online: boolean) {
		const paths = pathsOf(id);
		await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
		await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
		// Paired with the device that signed the repos' settings.
		await writeFile(join(paths.configDir, "devices.json"), devicesJson([key]), {
			mode: 0o600,
		});
		runners.add((await loadOrCreateRunnerKey(paths.configDir)).pub, name, id);
		if (!online) return;
		const home = join(dir, `${id}-home`);
		await mkdir(join(home, "work"), { recursive: true });
		for (const r of repos)
			execFileSync("git", [
				"clone",
				"-q",
				"-o",
				"fox-sync",
				ups[r.name],
				join(home, r.path),
			]);
		// As `serve` reads it from the runner's env file.
		const { dailyCloud } = serveOptions({
			home,
			env: {
				HUB_URL: "ws://127.0.0.1/unused",
				CF_ACCESS_CLIENT_ID: "id",
				CF_ACCESS_CLIENT_SECRET: "secret",
				...(id === "rho" && {
					DAILY_CLOUD_URL: `http://127.0.0.1:${(cloud.address() as AddressInfo).port}/routines/made-up/fire`,
					DAILY_CLOUD_TOKEN: TOKEN,
				}),
			},
		});
		const runner = new Runner({
			paths,
			repos,
			home,
			hubUrl: `${hub.base}/runner/ws`,
			hubHeaders: async () => ({
				"Cf-Access-Jwt-Assertion": await jwt(
					{ common_name: "runner.access" },
					"aud-runner",
				),
			}),
			claude: { bin: process.execPath, prefixArgs: [FAKE_CLAUDE] },
			quotaProbeIdleMs: 3_600_000,
			log: (m) => {
				if (id === "rho") log.push(m);
				if (process.env.FOX_E2E_LOG) console.error(`[${id}] ${m}`);
			},
			...(dailyCloud && { dailyCloud }),
			dailyCloudPollMs: 100,
			dailyCloudTimeoutMs: o.timeoutMs ?? 60_000,
		});
		live.push(runner);
		await runner.start();
		await waitFor(
			() => hub.relay.runnerState(id).autoStart !== undefined,
			`${id} online and reported`,
		);
	}
	await addRunner("nova", "NOVA", o.nova ?? false);
	await addRunner("rho", "Rho", true);

	let admin: AdminPage | undefined;
	return {
		/** The cloud repo's bare canonical copy. */
		up,
		ups,
		fires,
		log,
		/** Test script runs: "<repo> <suite> <cwd> <HEAD>". */
		ran: async () =>
			(await readFile(marker, "utf8").catch(() => ""))
				.split("\n")
				.filter(Boolean),
		/** The owner sets the daily time on NOVA and the hub's clock passes it. */
		async dailyTime() {
			const at = Math.ceil(now() / 60_000) * 60_000 + 60_000;
			const res = await fetch(`${hub.http}/admin/api/daily`, {
				method: "PUT",
				headers: {
					...(await ownerHeaders()),
					"X-Fox": "1",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					runner: "nova",
					time: hhmm(at),
				}),
			});
			assert.equal(res.status, 200, await res.text());
			skew += at - now() + 2000;
		},
		/** The records as the page gets them. */
		async records() {
			const res = await fetch(`${hub.http}/admin/api/daily`, {
				headers: await ownerHeaders(),
			});
			return ((await res.json()) as { records: DailyRecord[] }).records;
		},
		/** A page paired with the Rho, on the Daily tests tab. */
		async page() {
			admin = await openAdmin(hub.http, ownerHeaders);
			const { page } = admin;
			await pairInPage(page, controlSocket(pathsOf("rho")), "Playwright");
			await page
				.locator("nav.tabs")
				.getByRole("link", { name: "Daily tests" })
				.click();
			await page.locator("fox-daily").waitFor({ state: "visible" });
			return admin;
		},
		async close() {
			await admin?.context.close();
			for (const r of live) await r.stop();
			hub.made.close();
			(hub.server as Server).closeAllConnections();
			hub.server.close();
			cloud.closeAllConnections();
			cloud.close();
			daily.close();
			listed.close();
		},
	};
}
export type DailyCloudWorld = Awaited<ReturnType<typeof dailyCloudWorld>>;
