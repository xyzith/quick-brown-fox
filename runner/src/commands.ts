/**
 * Slash command lists for completion in the browser.
 *
 * A probe spawns `claude -p` stream-json in the cwd, writes only an
 * `initialize` control_request and kills the process once the matching
 * control_response arrives: no turn, no tokens, no transcript. Answers are
 * cached per cwd for 5 minutes; requests for the same cwd share one probe;
 * at most MAX_PROBES run at once (a further one fails, no queue); failures
 * are not cached.
 *
 * `commands` includes ones a headless session cannot run (doctor, …). Real
 * sessions name those in `system/init.terminal_slash_commands`; the runner
 * records the latest list (persisted, it does not depend on the cwd) and
 * takes them out when answering, cached lists included.
 */
import { type ChildProcess, spawn } from "node:child_process";
import {
	open,
	readdir,
	readFile,
	realpath,
	stat,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { SlashCommand } from "@fox/shared";
import type { ClaudeCommand } from "./sessions.ts";
import { childEnv } from "./sessions.ts";

export const CACHE_MS = 5 * 60_000;
export const MAX_PROBES = 2;
export const PROBE_TIMEOUT_MS = 20_000;
const KILL_GRACE_MS = 5_000;
const MAX_DESC = 300;
const MAX_COMMANDS = 500;

export interface SlashCommandsOptions {
	timeoutMs?: number;
	cacheMs?: number;
	now?: () => number;
	log?: (m: string) => void;
}

export class SlashCommands {
	readonly #claude: ClaudeCommand;
	readonly #file: string;
	readonly #stateDir: string;
	readonly #o: SlashCommandsOptions;
	readonly #cache = new Map<string, { at: number; commands: SlashCommand[] }>();
	readonly #inflight = new Map<string, Promise<SlashCommand[]>>();
	#terminal = new Set<string>();
	#loaded?: Promise<void>;
	/** Probes spawned so far (tests). */
	spawned = 0;

	constructor(
		claude: ClaudeCommand,
		stateDir: string,
		o: SlashCommandsOptions = {},
	) {
		this.#claude = claude;
		this.#stateDir = stateDir;
		this.#file = join(stateDir, "terminal-commands.json");
		this.#o = o;
	}

	#now() {
		return (this.#o.now ?? Date.now)();
	}

	#load(): Promise<void> {
		this.#loaded ??= readFile(this.#file, "utf8").then(
			(raw) => {
				const v = JSON.parse(raw) as unknown;
				if (Array.isArray(v) && !this.#terminal.size)
					this.#terminal = new Set(v.filter((x) => typeof x === "string"));
			},
			() => this.#seed(),
		);
		return this.#loaded;
	}

	/** No list saved yet: take it from the newest sessions' init lines. */
	async #seed() {
		const dir = join(this.#stateDir, "sessions");
		const ids = await readdir(dir).catch(() => [] as string[]);
		const dated = await Promise.all(
			ids.map(async (id) => {
				const f = join(dir, id, "out.jsonl");
				return { f, t: (await stat(f).catch(() => undefined))?.mtimeMs ?? 0 };
			}),
		);
		for (const { f, t } of dated.sort((a, b) => b.t - a.t).slice(0, 10)) {
			if (!t || this.#terminal.size) return;
			const h = await open(f, "r").catch(() => undefined);
			if (!h) continue;
			try {
				const buf = Buffer.alloc(256 * 1024);
				const { bytesRead } = await h.read(buf, 0, buf.length, 0);
				for (const line of buf
					.subarray(0, bytesRead)
					.toString("utf8")
					.split("\n")) {
					if (!line.includes('"terminal_slash_commands"')) continue;
					try {
						this.observe(JSON.parse(line));
					} catch {}
					break;
				}
			} finally {
				await h.close();
			}
		}
	}

	/** Feed every session event: picks up system/init.terminal_slash_commands. */
	observe(event: unknown) {
		const e = event as {
			type?: unknown;
			subtype?: unknown;
			terminal_slash_commands?: unknown;
		} | null;
		if (e?.type !== "system" || e.subtype !== "init") return;
		const t = e.terminal_slash_commands;
		if (!Array.isArray(t)) return;
		const names = t.filter((x): x is string => typeof x === "string");
		const next = new Set(names);
		if (
			next.size === this.#terminal.size &&
			names.every((n) => this.#terminal.has(n))
		)
			return;
		this.#terminal = next;
		this.#loaded = Promise.resolve();
		void writeFile(this.#file, JSON.stringify(names), { mode: 0o600 }).catch(
			() => {},
		);
	}

	/** Commands for `cwd`, without the terminal-only ones. Throws on timeout / failure / too many probes. */
	async list(cwd: string): Promise<SlashCommand[]> {
		await this.#load();
		const key = await realpath(cwd).catch(() => cwd);
		const now = this.#now();
		for (const [k, v] of this.#cache)
			if (now - v.at >= (this.#o.cacheMs ?? CACHE_MS)) this.#cache.delete(k);
		const hit = this.#cache.get(key)?.commands;
		const all = await (hit ?? this.#inflight.get(key) ?? this.#startProbe(key));
		return all.filter((c) => !this.#terminal.has(c.name));
	}

	#startProbe(cwd: string): Promise<SlashCommand[]> {
		if (this.#inflight.size >= MAX_PROBES)
			throw new Error("too many slash command probes running; try again");
		const p = this.#probe(cwd)
			.then((commands) => {
				this.#cache.set(cwd, { at: this.#now(), commands });
				return commands;
			})
			.finally(() => this.#inflight.delete(cwd));
		this.#inflight.set(cwd, p);
		return p;
	}

	#probe(cwd: string): Promise<SlashCommand[]> {
		this.spawned++;
		const args = [
			...(this.#claude.prefixArgs ?? []),
			"-p",
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"--verbose",
		];
		const child = spawn(this.#claude.bin, args, {
			cwd,
			env: childEnv(this.#claude),
			stdio: ["pipe", "pipe", "ignore"],
		});
		const requestId = `slash-${crypto.randomUUID()}`;
		return new Promise<SlashCommand[]>((resolve, reject) => {
			let done = false;
			const finish = (err: Error | undefined, v?: SlashCommand[]) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				stopProbe(child);
				if (err) {
					this.#o.log?.(`slash commands in ${cwd}: ${err.message}`);
					reject(err);
				} else resolve(v ?? []);
			};
			const timer = setTimeout(
				() => finish(new Error("slash command probe timed out")),
				this.#o.timeoutMs ?? PROBE_TIMEOUT_MS,
			);
			child.once("error", (e) => finish(e));
			// "close", not "exit": stdout is drained by then, so a last line is not lost.
			child.once("close", (code, signal) =>
				finish(
					new Error(
						`claude exited before answering (${signal ?? `code ${code}`})`,
					),
				),
			);
			child.stdin.on("error", () => {});
			createInterface({ input: child.stdout }).on("line", (line) => {
				let o: {
					type?: unknown;
					response?: {
						subtype?: unknown;
						request_id?: unknown;
						error?: unknown;
						response?: { commands?: unknown };
					};
				};
				try {
					o = JSON.parse(line);
				} catch {
					return;
				}
				const r = o?.response;
				if (o?.type !== "control_response" || r?.request_id !== requestId)
					return;
				if (r.subtype !== "success")
					return finish(
						new Error(`initialize failed: ${String(r.error ?? r.subtype)}`),
					);
				finish(undefined, toCommands(r.response?.commands));
			});
			child.stdin.write(
				`${JSON.stringify({
					type: "control_request",
					request_id: requestId,
					request: { subtype: "initialize" },
				})}\n`,
			);
		});
	}
}

/** SIGTERM a probe's claude, SIGKILL if it is still there after a grace period. */
export function stopProbe(child: ChildProcess) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	child.kill("SIGTERM");
	const t = setTimeout(() => {
		if (child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
	}, KILL_GRACE_MS);
	t.unref();
	child.once("exit", () => clearTimeout(t));
}

function toCommands(v: unknown): SlashCommand[] {
	if (!Array.isArray(v)) return [];
	const out: SlashCommand[] = [];
	const seen = new Set<string>();
	for (const c of v) {
		const o = c as {
			name?: unknown;
			description?: unknown;
			argumentHint?: unknown;
		};
		const name = typeof o?.name === "string" ? o.name.replace(/^\//, "") : "";
		if (!name || /\s/.test(name) || name.length > 200 || seen.has(name))
			continue;
		seen.add(name);
		const description = typeof o.description === "string" ? o.description : "";
		out.push({
			name,
			description:
				description.length > MAX_DESC
					? `${description.slice(0, MAX_DESC - 1)}…`
					: description,
			argumentHint:
				typeof o.argumentHint === "string" ? o.argumentHint.slice(0, 200) : "",
		});
		if (out.length >= MAX_COMMANDS) break;
	}
	return out;
}
