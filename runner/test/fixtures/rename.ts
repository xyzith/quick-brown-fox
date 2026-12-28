/**
 * FOX-172, the project's rename: its old names, put together from pieces so
 * that a scan of the repo for them needs no exemption for this file, and
 * hub / runner processes that start in a home of their own, and a hub with
 * a runner for the page tests.
 *
 * A process gets a fresh env (HOME, PATH and what the test gives), never
 * this one's: the machine that runs the tests runs a real runner, and an
 * inherited variable could lead a test's process to its files.
 */
import { spawn } from "node:child_process";
import {
	chmod,
	mkdir,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RunnerStore } from "../../../hub/src/runners.ts";
import { TicketStore } from "../../../hub/src/tickets.ts";
import { controlSocket, type RunnerPaths } from "../../src/paths.ts";
import { Runner } from "../../src/runner.ts";
import { loadOrCreateRunnerKey } from "../../src/store.ts";
import { ticketCall } from "../../src/worker-cli.ts";
import { jwt } from "./access.ts";
import { buildWeb, webDirs } from "./browser.ts";
import { type FinishWorld, finishReady, finishTicket } from "./finish-world.ts";
import { startHub, type TestHub } from "./hub.ts";
import { gitRepo, waitFor, withSync } from "./util.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** The old project name, lower case. */
export const OLD_NAME = ["na", "vihub"].join("");
/** The old ticket reference prefix, dash included. */
export const OLD_REF = `${["N", "H"].join("")}-`;
/** The old name of the canonical git remote. */
export const OLD_REMOTE = `${OLD_REF.toLowerCase()}sync`;
/** The old name anywhere, or an old ticket reference. */
export const OLD_ANYWHERE = new RegExp(`${OLD_NAME}|\\b${OLD_REF}[0-9N]`, "i");

const FAKE = fileURLToPath(new URL("./fake-claude.mjs", import.meta.url));

export interface Started {
	/** The exit code when it ended by itself before it was ready. */
	exit?: number | null;
	/** Everything it printed, both streams. */
	out(): string;
	/** SIGTERM, then waits for its end (SIGKILL after 10 s). */
	stop(): Promise<void>;
}

/**
 * Runs `entry` (a repo path, by tsx) with home dir `home` until `ready` or
 * until it ends by itself. `env` is added to HOME and PATH, nothing else is.
 */
export async function startIn(
	home: string,
	entry: string,
	args: string[],
	env: Record<string, string>,
	ready: (out: string) => boolean | Promise<boolean>,
): Promise<Started> {
	const child = spawn(
		process.execPath,
		["--import", "tsx", join(ROOT, entry), ...args],
		{
			// The package's dir, where node finds tsx.
			cwd: join(ROOT, entry.split("/")[0]),
			env: {
				HOME: home,
				PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
				...env,
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	let out = "";
	for (const s of [child.stdout, child.stderr])
		s.on("data", (b: Buffer) => {
			out += b.toString();
		});
	let ended = false;
	child.once("close", () => {
		ended = true;
	});
	const stop = async () => {
		if (ended) return;
		child.kill("SIGTERM");
		await waitFor(() => ended, `${entry} stopped`, 10_000).catch(() =>
			child.kill("SIGKILL"),
		);
	};
	try {
		await waitFor(
			async () => ended || (await ready(out)),
			`${entry} ready`,
			60_000,
		);
	} catch (e) {
		await stop();
		throw new Error(`${(e as Error).message}\n${out}`);
	}
	return { exit: ended ? child.exitCode : undefined, out: () => out, stop };
}

/** A `claude` executable at `file` that is the fake one. */
export async function fakeClaudeBin(file: string): Promise<string> {
	await mkdir(dirname(file), { recursive: true });
	await writeFile(
		file,
		`#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`,
	);
	await chmod(file, 0o755);
	return file;
}

/** Every file under `dir` (relative path → content, hex), to compare a dir before and after. */
export async function treeOf(dir: string): Promise<Record<string, string>> {
	const files: Record<string, string> = {};
	for (const e of await readdir(dir, { recursive: true, withFileTypes: true }))
		if (e.isFile()) {
			const f = join(e.parentPath, e.name);
			files[f.slice(dir.length + 1)] = (await readFile(f)).toString("hex");
		}
	return files;
}

export interface PageWorld {
	hub: TestHub;
	tickets: TicketStore;
	paths: RunnerPaths;
	/** Starts the runner; resolves once it is online. */
	startRunner(): Promise<void>;
	close(): Promise<void>;
}

/**
 * A hub serving the web build, with one listed repo ("demo") and one approved
 * runner (id "nova", fake claude, auto-start off), all under `dir`, whose names
 * never hold the old project name.
 */
export async function pageWorld(dir: string): Promise<PageWorld> {
	const repo = withSync(gitRepo(join(dir, "demo")));
	const repos = [{ name: "demo", path: repo }];
	const web = await webDirs();
	await buildWeb(web);
	const tickets = new TicketStore(join(dir, "hub.db"), undefined, repos);
	const runners = new RunnerStore(join(dir, "hub.db"));
	const hub = await startHub({
		web,
		tickets,
		runners,
		repos,
		log: () => {},
	});
	const paths = {
		configDir: join(dir, "config"),
		stateDir: join(dir, "state"),
	};
	const home = join(dir, "home");
	for (const d of [paths.configDir, paths.stateDir, home])
		await mkdir(d, { recursive: true, mode: 0o700 });
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	const { pub } = await loadOrCreateRunnerKey(paths.configDir);
	runners.add(pub, "First", "nova");
	const runner = new Runner({
		paths,
		home,
		hubUrl: `${hub.base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "runner.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		selfCheckIntervalMs: 3_600_000,
	});
	return {
		hub,
		tickets,
		paths,
		startRunner: async () => {
			await runner.start();
			await waitFor(
				() => hub.relay.runnerState("nova").autoStart !== undefined,
				"the runner is online",
			);
		},
		close: async () => {
			await runner.stop();
			hub.made.close();
			hub.server.close();
			await rm(web.distDir, { recursive: true, force: true });
		},
	};
}

/**
 * A ticket the scheduler started on `w`'s NOVA runner, once its fake claude's
 * first turn is over: its id, its session's worktree, and `call`, the
 * session's own `ticket <op>`.
 */
export async function workingTicket(w: FinishWorld, title: string) {
	const id = await finishReady(w, title);
	const sid = await waitFor(() => {
		const t = finishTicket(w, id);
		return t.status === "running" && t.sessions.at(-1);
	}, `ticket ${id} runs`).catch((e: Error) => {
		throw new Error(`${e.message}; its log: ${w.logs.nova.join(" | ")}`);
	});
	const out = await waitFor(async () => {
		const text = await readFile(
			join(w.paths.nova.stateDir, "sessions", sid, "out.jsonl"),
			"utf8",
		).catch(() => "");
		return text.includes('"type":"result"') && text;
	}, `the first turn of ${sid}`);
	// The variable's prefix is the project's: any will do.
	const token = /"[A-Z]+_SESSION_TOKEN":"([^"]+)"/.exec(out)?.[1];
	if (!token) throw new Error(`no session token in ${out.slice(0, 2000)}`);
	return {
		id,
		worktree: join(w.paths.nova.stateDir, "worktrees", sid),
		call: (op: string, args: Record<string, unknown>) =>
			ticketCall(controlSocket(w.paths.nova), token, op, args),
	};
}
