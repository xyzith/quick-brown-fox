import { type ChildProcess, execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { dateTimeText, type RunnerClaude } from "@fox/shared";
import type { ClaudeCommand } from "./sessions.ts";

/**
 * The runner's claude login (FOX-105). `claude auth status` says whether it
 * is logged in and the plan; the credentials file (`.credentials.json` in
 * claude's config dir) has the refresh token's expiry, the moment a new
 * login is needed (the access token renews itself, so it is not shown).
 */
export type AgentLogin = Pick<
	RunnerClaude,
	"loggedIn" | "plan" | "expiresAt" | "account" | "email"
>;

/** Where claude keeps its login; `claude.env` names that dir when it is the runner's own (FOX-107). */
export interface ClaudeAuthPlace {
	claude: ClaudeCommand;
	/** claude's config dir (the runner's own, else CLAUDE_CONFIG_DIR, else ~/.claude). */
	configDir: string;
}

function authEnv(p: ClaudeAuthPlace): NodeJS.ProcessEnv {
	p.claude.guard?.();
	// BROWSER: never open a browser on the runner's machine; the page shows the URL.
	return { ...process.env, BROWSER: "true", ...p.claude.env };
}

/** `claude auth status --json`'s answer (it exits 1 when not logged in), or undefined. */
function authStatus(
	p: ClaudeAuthPlace,
): Promise<Record<string, unknown> | undefined> {
	return new Promise((resolve) => {
		execFile(
			p.claude.bin,
			[...(p.claude.prefixArgs ?? []), "auth", "status", "--json"],
			{ env: authEnv(p), timeout: 15_000, maxBuffer: 1 << 20 },
			(_err, stdout) => {
				try {
					const o = JSON.parse(String(stdout));
					resolve(typeof o === "object" && o !== null ? o : undefined);
				} catch {
					resolve(undefined);
				}
			},
		);
	});
}

async function credentials(
	dir: string,
): Promise<Record<string, unknown> | undefined> {
	try {
		const o = JSON.parse(
			await readFile(join(dir, ".credentials.json"), "utf8"),
		);
		const oauth = o?.claudeAiOauth;
		return typeof oauth === "object" && oauth !== null ? oauth : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The login as far as it can be told: `auth status` (its `loginExpiresAt`
 * is the refresh token's expiry), else, when claude gave no answer, the
 * credentials file (a refresh token, `refreshTokenExpiresAt`). Never the
 * two mixed: a claude that knows of no expiry (a stand-in under test) is
 * never given the file's. Nothing either way (an old claude, a stand-in
 * that knows no `auth`) = not known, which blocks nothing. The account
 * (FOX-107) is the credentials' `accountUuid`, the email `auth status`'s.
 */
export async function claudeLogin(p: ClaudeAuthPlace): Promise<AgentLogin> {
	const [st, file] = await Promise.all([
		authStatus(p),
		credentials(p.configDir),
	]);
	const said = typeof st?.loggedIn === "boolean" ? st : undefined;
	const cred = said ? undefined : file;
	const loggedIn = said
		? (said.loggedIn as boolean)
		: typeof cred?.refreshToken === "string"
			? true
			: undefined;
	if (!loggedIn) return loggedIn === false ? { loggedIn } : {};
	const src = said ?? cred;
	const plan = src?.subscriptionType;
	const expiresAt = said
		? typeof said.loginExpiresAt === "string"
			? Date.parse(said.loginExpiresAt)
			: undefined
		: cred?.refreshTokenExpiresAt;
	const account = file?.accountUuid;
	const email = said?.email;
	return {
		loggedIn,
		...(typeof plan === "string" && plan && { plan }),
		...(typeof account === "string" && account && { account }),
		...(typeof email === "string" && email && { email }),
		...(typeof expiresAt === "number" &&
			Number.isFinite(expiresAt) &&
			expiresAt > 0 && { expiresAt }),
	};
}

/** Why this login keeps tickets off the runner (its self-check's env.claude), if it does. */
export function loginProblem(
	l: AgentLogin,
	now = Date.now(),
	name = "claude",
): string | undefined {
	if (l.loggedIn === false)
		return `${name} is not logged in (log in from the Runner tab)`;
	if (l.loggedIn && l.expiresAt !== undefined && l.expiresAt <= now)
		return `claude login expired ${dateTimeText(new Date(l.expiresAt).toISOString())} (log in again from the Runner tab)`;
	return undefined;
}

/** The URL, once whitespace after it shows it was printed whole. */
const URL_RE = /https:\/\/\S+(?=\s)/;
const ESC = String.fromCharCode(27);
/** Terminal colour and cursor codes (CSI) and titles (OSC), which never belong in the URL. */
const ANSI_RE = new RegExp(
	`${ESC}\\[[0-9;?]*[A-Za-z]|${ESC}\\][^${String.fromCharCode(7)}]*${String.fromCharCode(7)}`,
	"g",
);
/** A device code: in the URL, or alone on a line. */
const DEVICE_CODE_RE =
	/[?&]user_code=([\w-]+)|^\s*([A-Z0-9]{4}-[A-Z0-9]{4})\s*$/m;
/** How long the CLI may take to print its URL. */
const URL_WAIT_MS = 30_000;
/** How long a code may take to be checked. */
const CODE_WAIT_MS = 60_000;

/** The CLI login a LoginFlow runs. */
export interface LoginCommand {
	/** Its command, for error texts. */
	name: string;
	bin: string;
	args: string[];
	env: NodeJS.ProcessEnv;
}

export const claudeLoginCommand = (p: ClaudeAuthPlace): LoginCommand => ({
	name: "claude auth login",
	bin: p.claude.bin,
	args: [...(p.claude.prefixArgs ?? []), "auth", "login", "--claudeai"],
	env: authEnv(p),
});

/**
 * One CLI login (`claude auth login`, `grok login`) from the page: start() runs it and gives the URL
 * it prints; code() writes the owner's code to its stdin and waits for it
 * to end (exit 0 = logged in; else claude's reason); cancel() and the time
 * limit kill it. claude writes the credentials only on success, so a failed
 * or cancelled flow leaves the login as it was. `ended` settles once, with
 * the failure reason or undefined.
 */
export class LoginFlow {
	readonly #child: ChildProcess;
	#out = "";
	#exit?: { code: number | null };
	#why?: string;
	readonly #exited: Promise<void>;
	readonly #timer: ReturnType<typeof setTimeout>;
	#coding = false;

	readonly #name: string;

	constructor(c: LoginCommand, timeoutMs: number) {
		this.#name = c.name;
		this.#child = spawn(c.bin, c.args, {
			env: c.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const take = (b: Buffer) => {
			this.#out = (this.#out + b.toString())
				.replace(ANSI_RE, "")
				.slice(-20_000);
		};
		this.#child.stdout?.on("data", take);
		this.#child.stderr?.on("data", take);
		this.#child.stdin?.on("error", () => {});
		this.#exited = new Promise((resolve) => {
			this.#child.on("error", (e) => {
				this.#why ??= `cannot run ${c.name}: ${e.message}`;
				this.#exit ??= { code: null };
				resolve();
			});
			this.#child.on("close", (code) => {
				this.#exit ??= { code };
				resolve();
			});
		});
		this.#timer = setTimeout(
			() =>
				this.#kill(`Login timed out after ${Math.round(timeoutMs / 1000)}s`),
			timeoutMs,
		);
		this.#timer.unref();
		void this.#exited.then(() => clearTimeout(this.#timer));
	}

	/** Undefined while it runs; else why it failed ("" = it succeeded). */
	get result(): string | undefined {
		if (!this.#exit) return undefined;
		if (this.#exit.code === 0 && !this.#why) return "";
		return this.#why ?? this.#reason();
	}

	/** Settles when claude ended: undefined = logged in, else why not. */
	get ended(): Promise<string | undefined> {
		return this.#exited.then(() => this.result || undefined);
	}

	/** claude's own words for a failure: its last "Couldn't log in" line, else its last line. */
	#reason(): string {
		const lines = this.#out
			.split(/\r?\n/)
			.map((l) => l.replace(/^.*Paste code here if prompted >\s*/, "").trim())
			.filter(Boolean);
		const line =
			lines.findLast((l) => /couldn'?t log in|error|fail/i.test(l)) ??
			lines.at(-1);
		return line ?? `${this.#name} exited with ${this.#exit?.code}`;
	}

	/** The authorization URL the CLI prints (rejects if it ends or is silent first). */
	url(): Promise<string> {
		return this.#printed(URL_RE, "URL");
	}

	/** The code the owner compares or types on that page (a device login). */
	deviceCode(): Promise<string> {
		return this.#printed(DEVICE_CODE_RE, "code");
	}

	async #printed(re: RegExp, what: string): Promise<string> {
		const end = Date.now() + URL_WAIT_MS;
		while (Date.now() < end) {
			const m = re.exec(this.#out);
			if (m) return m[1] ?? m[2] ?? m[0];
			if (this.#exit) throw new Error(this.result || `${this.#name} ended`);
			await new Promise((r) => setTimeout(r, 50));
		}
		const why = `${this.#name} printed no ${what}`;
		this.#kill(why);
		throw new Error(why);
	}

	/** Hands the code to claude and waits for the outcome; throws with the reason on failure. */
	async code(code: string): Promise<void> {
		if (this.#exit) throw new Error(this.result || "This login already ended");
		if (this.#coding) throw new Error("A code was already sent; wait for it");
		this.#coding = true;
		this.#child.stdin?.write(`${code.trim()}\n`);
		const late = setTimeout(
			() => this.#kill("claude did not finish the login in time"),
			CODE_WAIT_MS,
		);
		const why = await this.ended;
		clearTimeout(late);
		if (why) throw new Error(why);
	}

	cancel() {
		this.#kill("Login cancelled");
	}

	#kill(why: string) {
		if (this.#exit) return;
		this.#why ??= why;
		this.#child.kill("SIGTERM");
	}
}
