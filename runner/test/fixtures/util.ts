/**
 * Small helpers every e2e file needs (FOX-67): waiting, git, a throwaway
 * repo and running a command (the runner CLI too). Import them from here; do not copy them.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { chmod, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Ticket } from "@fox/shared";
import { type PairedDevice, readJson } from "../../src/store.ts";
import "./claude-dir.ts";

/** Today (or `d`) as the local YYYY-MM-DD, as deploy/backup-db.mjs names snapshots. */
export function localDate(d = new Date()): string {
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** The hub.db snapshots (`hub-YYYY-MM-DD.db`) in `dir`, sorted; [] when `dir` is missing. */
export const snapshots = (dir: string): Promise<string[]> =>
	readdir(dir)
		.then((f) => f.filter((n) => /^hub-\d{4}-\d{2}-\d{2}\.db$/.test(n)).sort())
		.catch(() => []);

/** `at` is an ISO time between `from` (ms) and now, give or take a second. */
export function assertAt(at: string, from: number) {
	assert.match(at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/, at);
	const t = Date.parse(at);
	assert.ok(t >= from - 1000 && t <= Date.now() + 1000, `${at} is now-ish`);
}

/** Tells whether the system clock has got to `at`, also once it was set back again. */
export function clockProof(at: number): () => boolean {
	let offset = Number.NEGATIVE_INFINITY;
	const reached = () => {
		offset = Math.max(offset, Date.now() - performance.now());
		return offset + performance.now() >= at;
	};
	const timer = setInterval(() => reached() && clearInterval(timer), 20);
	timer.unref();
	return reached;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Polls `f` every 20ms until it returns something truthy; throws after `ms`,
 * naming `what` (a function: worked out then).
 */
export async function waitFor<T>(
	f: () => T | undefined | false | Promise<T | undefined | false>,
	what: string | (() => string),
	ms = 20_000,
): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = await f();
		if (v) return v;
		if (Date.now() > end)
			throw new Error(`timed out: ${typeof what === "string" ? what : what()}`);
		await sleep(20);
	}
}

/** The lines of `text` written to their end: the last one may still be half there. */
export const wholeLines = (text: string) =>
	text.split("\n").slice(0, -1).filter(Boolean);

/** Writes a file with `mode`, making its directories. */
export async function putFile(file: string, text: string, mode = 0o644) {
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, text);
	await chmod(file, mode);
}

/**
 * Makes writes to `file` fail until the returned function is called: a
 * non-empty directory in its place fails the rename even for root.
 */
export async function breakFile(file: string) {
	const aside = `${file}.aside`;
	await rename(file, aside);
	await mkdir(join(file, "in-the-way"), { recursive: true });
	return async () => {
		await rm(file, { recursive: true });
		await rename(aside, file);
	};
}

/** `git -C cwd …` as the test identity, its output trimmed. */
export const git = (cwd: string, ...args: string[]) =>
	execFileSync(
		"git",
		[
			"-C",
			cwd,
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.invalid",
			...args,
		],
		{ encoding: "utf8" },
	).trim();

/**
 * A git repo on `main` at `dir` with `files` (path → text) in its first
 * commit and a test identity in its config; returns `dir`.
 */
export function gitRepo(
	dir: string,
	files: Record<string, string> = { "a.txt": "a\n" },
): string {
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.email", "t@example.invalid");
	git(dir, "config", "user.name", "t");
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, file)), { recursive: true });
		writeFileSync(join(dir, file), text);
	}
	git(dir, "add", ".");
	git(dir, "commit", "-qm", "init");
	return dir;
}

/**
 * Give repo `dir` a fox-sync remote: a bare copy next to it (`<dir>.sync.git`),
 * as every listed repo has (FOX-128: the hub's list reaches every runner, whose
 * self-check wants the remote); returns `dir`.
 */
export function withSync(dir: string): string {
	const bare = `${dir}.sync.git`;
	git(dirname(dir), "clone", "-q", "--bare", dir, bare);
	git(dir, "remote", "add", "fox-sync", bare);
	git(dir, "fetch", "-q", "fox-sync");
	return dir;
}

/**
 * The environment for a nested `node --test` run: without this run's
 * NODE_TEST_* variables, which would make the child report to this test
 * runner instead of printing TAP.
 */
export const childTestEnv = (extra: NodeJS.ProcessEnv = {}) => ({
	...Object.fromEntries(
		Object.entries(process.env).filter(([k]) => !k.startsWith("NODE_TEST")),
	),
	...extra,
});

export interface RunResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

/** Runs a command to its end, `input` on its stdin; never rejects on a non-zero exit. */
export function run(
	cmd: string,
	args: string[],
	opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {},
): Promise<RunResult> {
	return new Promise((resolve, reject) => {
		const p = spawn(cmd, args, { cwd: opts.cwd, env: opts.env });
		let stdout = "";
		let stderr = "";
		p.stdout.on("data", (d) => {
			stdout += d;
		});
		p.stderr.on("data", (d) => {
			stderr += d;
		});
		p.on("error", reject);
		p.on("close", (code) => resolve({ code, stdout, stderr }));
		p.stdin.end(opts.input ?? "");
	});
}

/**
 * The real `fox-runner` CLI as a session's Bash runs it: `env` is the
 * session's FOX_ env (FOX_RUNNER_BIN names the CLI). Async: the
 * runner it talks to may live in this process. `cwd`: the folder it runs in.
 */
export const runnerCli = (
	env: Record<string, string>,
	args: string[],
	input?: string,
	cwd?: string,
) =>
	run(env.FOX_RUNNER_BIN, args, {
		cwd,
		env: { ...process.env, ...env },
		input,
	});

/** The files of the repo at `root` on disk, tracked or new (not ignored). */
export const repoFiles = (root: string) =>
	execFileSync(
		"git",
		["ls-files", "--cached", "--others", "--exclude-standard"],
		{ cwd: root, encoding: "utf8" },
	)
		.split("\n")
		.filter((f) => f && existsSync(join(root, f)));

/**
 * Every file of the repo at `root` whose name or a line of whose text `found`
 * says yes to: `<file> (its name)` or `<file>:<line>: <text>`.
 */
export function scanRepo(
	root: string,
	found: (line: string) => boolean,
): string[] {
	const hits: string[] = [];
	for (const file of repoFiles(root)) {
		if (found(file)) hits.push(`${file} (its name)`);
		if (!statSync(join(root, file)).isFile()) continue;
		const text = readFileSync(join(root, file), "utf8");
		if (text.includes("\0")) continue; // binary
		text.split("\n").forEach((line, i) => {
			// A lockfile's hashes are random letters.
			if (!/^\s*"integrity": /.test(line) && found(line))
				hits.push(`${file}:${i + 1}: ${line.trim().slice(0, 120)}`);
		});
	}
	return hits;
}

/** Fails when scanRepo found any: how many, and the first of them. */
export function assertNoHits(what: string, hits: string[]) {
	const first = hits.slice(0, 15).map((h) => `  ${h}`);
	assert.ok(
		hits.length === 0,
		`${what}: ${hits.length} left\n${first.join("\n")}`,
	);
}

/** Rewrites ticket `id` in the hub's SQLite file behind the hub's back. */
export function tamperTicket(
	dbPath: string,
	id: number,
	f: (t: Ticket) => void,
) {
	const db = new DatabaseSync(dbPath);
	try {
		const r = db.prepare("SELECT doc FROM tickets WHERE id = ?").get(id);
		const t = JSON.parse(String(r?.doc)) as Ticket;
		f(t);
		db.prepare("UPDATE tickets SET doc = ? WHERE id = ?").run(
			JSON.stringify(t),
			id,
		);
	} finally {
		db.close();
	}
}

/**
 * A home of its own for a test's runner, made in `dir`: without one a runner
 * uses the real home, which its sandbox hides parts of (this checkout may lie
 * there) and whose ~/.claude it fills in (FOX-316).
 */
export function homeIn(dir: string): string {
	const home = join(dir, "home");
	mkdirSync(home, { recursive: true });
	return home;
}

/** The devices in a runner's devices.json, also one from before the shared list; none while it has no such file. */
export async function storedDevices(
	configDir: string,
): Promise<PairedDevice[]> {
	const file = await readJson<PairedDevice[] | { devices: PairedDevice[] }>(
		join(configDir, "devices.json"),
	);
	return Array.isArray(file) ? file : (file?.devices ?? []);
}
