/**
 * The quota probe (FOX-43): reads an agent's usage on a timer by starting
 * its CLI (`ProbeCli`), and kills it as soon as it told.
 *
 * claude (`claudeProbe`): rate-limit events come only while a session runs,
 * so an idle agent's quota goes stale. When no rate_limit_event has come in
 * for `idleMs` (10 minutes), the probe runs `claude -p --model haiku
 * --no-session-persistence` stream-json with one tiny turn, up to its
 * rate_limit_event. Grok: `grok/usage.ts` (FOX-230).
 *
 * At most one probe runs per agent; it gives up after `timeoutMs` (60s). A
 * timeout or a failure is only logged, and counts as an attempt: the next
 * one comes `idleMs` later. Modelled on the slash command probe (commands.ts).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { stopProbe } from "./commands.ts";
import { parseRateLimit, type Windows } from "./quota.ts";
import type { ClaudeCommand } from "./sessions.ts";
import { childEnv, userMessage } from "./sessions.ts";

export const PROBE_IDLE_MS = 10 * 60_000;
export const PROBE_TIMEOUT_MS = 60_000;
const PROMPT = "Reply with just: ok";

/** What a probe learned. */
export interface Usage {
	windows: Windows;
	/** The subscription's name, when the CLI says it with the usage. */
	plan?: string;
}

/** How an agent's CLI is asked for its usage. */
export interface ProbeCli {
	command: Pick<ClaudeCommand, "bin" | "env">;
	args: string[];
	/** Written to its stdin at the start. */
	first: string;
	/**
	 * Every JSON line of its stdout, until one gives the usage; throws when
	 * there will be none. `write` sends it more.
	 */
	read: (line: unknown, write: (text: string) => void) => Usage | undefined;
}

export interface QuotaProbeOptions {
	/** Where the CLI runs (the runner's state dir; no transcript is kept). */
	cwd: string;
	idleMs?: number;
	timeoutMs?: number;
	/**
	 * When the usage last came in by itself (ms since epoch; undefined: not
	 * since quota.json began; 0: it never does, so read at once and then
	 * every `idleMs`).
	 */
	lastEventAt: () => number | undefined;
	/** What the probe read; the runner stores its windows like a session's. */
	onUsage: (u: Usage) => void;
	log: (m: string) => void;
}

export class QuotaProbe {
	readonly #cli: ProbeCli;
	readonly #o: QuotaProbeOptions;
	/** When this was made: with no event on record, the idle time counts from here. */
	readonly #created = Date.now();
	/** When the last probe ended (0: none yet). */
	#lastTry = 0;
	#timer?: NodeJS.Timeout;
	#child?: ChildProcess;
	#stopped = false;

	constructor(cli: ProbeCli, o: QuotaProbeOptions) {
		this.#cli = cli;
		this.#o = o;
	}

	/** When the quota is stale and a probe is due. */
	get #due() {
		const last = Math.max(
			this.#o.lastEventAt() ?? this.#created,
			this.#lastTry,
		);
		return last + (this.#o.idleMs ?? PROBE_IDLE_MS);
	}

	start() {
		this.#arm();
	}

	stop() {
		this.#stopped = true;
		clearTimeout(this.#timer);
		if (this.#child) stopProbe(this.#child);
	}

	#arm() {
		clearTimeout(this.#timer);
		if (this.#stopped || this.#child) return;
		const wait = Math.max(0, this.#due - Date.now());
		this.#timer = setTimeout(() => void this.#fire(), wait);
		this.#timer.unref();
	}

	async #fire() {
		if (this.#stopped || this.#child) return;
		// An event came in since this was armed: wait from it.
		if (Date.now() < this.#due) return this.#arm();
		try {
			const u = await this.#probe();
			if (!this.#stopped) this.#o.onUsage(u);
		} catch (e) {
			// stop() kills a probe in flight: that is no failure.
			if (!this.#stopped) this.#o.log(`quota probe: ${(e as Error).message}`);
		}
		this.#lastTry = Date.now();
		this.#arm();
	}

	#probe(): Promise<Usage> {
		const { command, args, first, read } = this.#cli;
		const child = spawn(command.bin, args, {
			cwd: this.#o.cwd,
			env: childEnv(command),
			stdio: ["pipe", "pipe", "ignore"],
		});
		this.#child = child;
		return new Promise<Usage>((resolve, reject) => {
			let done = false;
			const finish = (err: Error | undefined, u?: Usage) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				stopProbe(child);
				this.#child = undefined;
				if (err) reject(err);
				else resolve(u as Usage);
			};
			const timer = setTimeout(
				() => finish(new Error("timed out")),
				this.#o.timeoutMs ?? PROBE_TIMEOUT_MS,
			);
			child.once("error", (e) => finish(e));
			// "close", not "exit": stdout is drained by then, so a last line is not lost.
			child.once("close", (code, signal) =>
				finish(
					new Error(
						`exited before it told its usage (${signal ?? `code ${code}`})`,
					),
				),
			);
			child.stdin?.on("error", () => {});
			createInterface({ input: child.stdout as NodeJS.ReadableStream }).on(
				"line",
				(line) => {
					let o: unknown;
					try {
						o = JSON.parse(line);
					} catch {
						return;
					}
					if (done) return;
					try {
						const u = read(o, (text) => child.stdin?.write(text));
						if (u) finish(undefined, u);
					} catch (e) {
						finish(e as Error);
					}
				},
			);
			child.stdin?.write(first);
		});
	}
}

export const claudeProbe = (claude: ClaudeCommand): ProbeCli => ({
	command: claude,
	args: [
		...(claude.prefixArgs ?? []),
		"-p",
		"--model",
		"haiku",
		"--no-session-persistence",
		// A bare turn: no MCP servers, settings (hooks, plugins), tools
		// or skills; claude still logs in as the owner.
		"--strict-mcp-config",
		"--setting-sources",
		"",
		"--tools",
		"",
		"--disable-slash-commands",
		"--input-format",
		"stream-json",
		"--output-format",
		"stream-json",
		"--verbose",
	],
	first: userMessage(PROMPT),
	read: (line) => {
		const windows = parseRateLimit(line);
		if (windows) return { windows };
		if ((line as { type?: unknown } | null)?.type === "result")
			throw new Error("the turn ended without a rate_limit_event");
		return undefined;
	},
});
