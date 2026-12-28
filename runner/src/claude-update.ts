/**
 * Keeps this machine's claude CLI up to date (FOX-223): sessions name no
 * model, so the CLI's version decides which one they run on. `claude update`
 * runs at start and then every `intervalMs`, whatever the CLI's own
 * `autoUpdates` setting says. A failure or a timeout is only logged; the
 * next period tries again. Sessions look `claude` up on every spawn, so new
 * and resumed ones get the new version and running ones are left alone.
 */
import { type ChildProcess, execFile } from "node:child_process";
import { promisify } from "node:util";
import { type ClaudeCommand, childEnv } from "./sessions.ts";

const run = promisify(execFile);

const UPDATE_INTERVAL_MS = 24 * 60 * 60_000;
export const UPDATE_TIMEOUT_MS = 5 * 60_000;
const VERSION_TIMEOUT_MS = 15_000;
/** Longest piece of claude's output put in the log. */
const MAX_LOG = 500;

export interface ClaudeUpdaterOptions {
	/** Where claude runs. */
	cwd: string;
	intervalMs?: number;
	timeoutMs?: number;
	/** `version` changed. */
	onVersion: () => void;
	log: (m: string) => void;
}

export class ClaudeUpdater {
	readonly #claude: ClaudeCommand;
	readonly #o: ClaudeUpdaterOptions;
	#timer?: NodeJS.Timeout;
	#running?: Promise<void>;
	#version?: string;
	#child?: ChildProcess;
	#stopped = false;

	constructor(claude: ClaudeCommand, o: ClaudeUpdaterOptions) {
		this.#claude = claude;
		this.#o = o;
	}

	/** The CLI's version, once read. */
	get version() {
		return this.#version;
	}

	start() {
		this.#tick();
		this.#timer = setInterval(
			() => this.#tick(),
			this.#o.intervalMs ?? UPDATE_INTERVAL_MS,
		);
		this.#timer.unref();
	}

	/** Kills an update in flight (the next start runs one again) and waits for it. */
	async stop() {
		clearInterval(this.#timer);
		this.#stopped = true;
		this.#child?.kill("SIGKILL");
		// A child of its own (npm) may hold these open and keep execFile waiting.
		this.#child?.stdout?.destroy();
		this.#child?.stderr?.destroy();
		await this.#running;
	}

	/** One at a time: a period that comes while an update still runs is skipped. */
	#tick() {
		this.#running ??= this.#round().finally(() => {
			this.#running = undefined;
		});
	}

	async #round() {
		await this.#readVersion();
		const timeout = this.#o.timeoutMs ?? UPDATE_TIMEOUT_MS;
		try {
			const out = await this.#run(["update"], timeout);
			this.#o.log(`claude update: ${oneLine(out) || "done"}`);
		} catch (e) {
			if (this.#stopped) return;
			const { killed, message } = e as Error & { killed?: boolean };
			this.#o.log(
				`claude update failed: ${killed ? `killed after ${timeout / 1000}s` : oneLine(message)}`,
			);
		}
		await this.#readVersion();
	}

	async #readVersion() {
		try {
			// "2.1.355 (Claude Code)"
			const out = await this.#run(["--version"], VERSION_TIMEOUT_MS);
			const version = out.trim().split(/\s/)[0];
			if (!version || version === this.#version) return;
			this.#version = version;
			this.#o.onVersion();
		} catch (e) {
			if (!this.#stopped)
				this.#o.log(`claude --version: ${oneLine((e as Error).message)}`);
		}
	}

	async #run(args: string[], timeout: number): Promise<string> {
		if (this.#stopped) throw new Error("stopped");
		const p = run(
			this.#claude.bin,
			[...(this.#claude.prefixArgs ?? []), ...args],
			{
				cwd: this.#o.cwd,
				env: childEnv(this.#claude),
				timeout,
				killSignal: "SIGKILL",
			},
		);
		this.#child = p.child;
		p.child.stdin?.on("error", () => {});
		p.child.stdin?.end();
		return (await p).stdout;
	}
}

/** Output of several lines as one log line. */
const oneLine = (s: string) =>
	s
		.trim()
		.replace(/\s*\n\s*/g, " / ")
		.slice(0, MAX_LOG);
