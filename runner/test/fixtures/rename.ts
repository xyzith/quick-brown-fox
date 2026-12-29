/**
 * Hub and runner processes that start in a home of their own.
 *
 * A process gets a fresh env (HOME, PATH and what the test gives), never
 * this one's: the machine that runs the tests runs a real runner, and an
 * inherited variable could lead a test's process to its files.
 */
import { spawn } from "node:child_process";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { waitFor } from "./util.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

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
