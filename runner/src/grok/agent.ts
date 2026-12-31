import { access, constants, writeFile } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentLogin, LoginCommand } from "../claude-auth.ts";
import type { ClaudeCommand } from "../sessions.ts";
import { shellQuote } from "../shell.ts";
import { ensurePrivateDir, readJson, writePrivate } from "../store.ts";
import { GROK_ASK, isObj } from "./events.ts";

/** The Grok CLI on this machine: on PATH, else where its installer puts it. */
export async function findGrok(home: string): Promise<string> {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!isAbsolute(dir)) continue;
		if (!(await grokProblem(join(dir, "grok")))) return join(dir, "grok");
	}
	return join(home, ".grok/bin/grok");
}

/** Why no Grok agent can run on this machine, if none can. */
export async function grokProblem(bin: string): Promise<string | undefined> {
	try {
		await access(bin, constants.X_OK);
		return undefined;
	} catch {
		return "Grok CLI is not installed on this machine: install it, then try again";
	}
}

const script = (name: string) =>
	fileURLToPath(new URL(`./${name}.ts`, import.meta.url));
/** Node runs these files as they are (no tsx: a session's cwd is any repo). */
const NODE_ARGS = ["--disable-warning=ExperimentalWarning"];
/** The owner may answer a question days later (in ms it still fits 32 bits). */
const ASK_TIMEOUT_S = 20 * 86_400;
/**
 * How long a command may run in the foreground, as for claude
 * (`FOREGROUND_ENV`); Grok moves one that takes longer to the background.
 */
const SHELL_TIMEOUT_S = 1800;

/**
 * How a Grok agent's sessions run: the adapter in place of claude, with the
 * agent's own GROK_HOME (its login and sessions, never the machine's
 * `~/.grok`). Writes its settings and the hook that turns Grok's questions
 * into cards.
 */
export async function openGrok(
	bin: string,
	home: string,
): Promise<ClaudeCommand> {
	await ensurePrivateDir(home);
	await ensurePrivateDir(join(home, "hooks"));
	// In place: a rename takes the read-only mount off it in the sandbox of a
	// session that outlived the last runner (FOX-316).
	await writeFile(
		join(home, "config.toml"),
		`[toolset.bash]\ntimeout_secs = ${SHELL_TIMEOUT_S}\nmax_timeout_secs = ${SHELL_TIMEOUT_S}\n`,
		{ mode: 0o600 },
	);
	const command = [process.execPath, ...NODE_ARGS, script("ask-hook")]
		.map(shellQuote)
		.join(" ");
	await writePrivate(
		join(home, "hooks/fox-ask.json"),
		JSON.stringify({
			hooks: {
				PreToolUse: [
					{
						matcher: GROK_ASK,
						hooks: [{ type: "command", command, timeout: ASK_TIMEOUT_S }],
					},
				],
			},
		}),
	);
	return {
		kind: "grok",
		bin: process.execPath,
		prefixArgs: [...NODE_ARGS, script("adapter"), "--grok-bin", bin],
		// Folder trust off: else Grok reads no AGENTS.md or skills of the repo.
		env: { GROK_HOME: home, GROK_FOLDER_TRUST: "0" },
	};
}

/** `grok login` with a device code: it prints a URL and a code, then waits. */
export const grokLoginCommand = (bin: string, home: string): LoginCommand => ({
	name: "grok login",
	bin,
	args: ["login", "--device-auth"],
	env: { ...process.env, BROWSER: "true", GROK_HOME: home },
});

/** The plan the last usage reading named (FOX-230): auth.json has none. */
const planFile = (home: string) => join(home, "fox/plan.json");

export async function saveGrokPlan(home: string, plan: string) {
	await ensurePrivateDir(join(home, "fox"));
	await writePrivate(planFile(home), JSON.stringify({ plan }));
}

/**
 * The login in `<home>/auth.json`: an entry with a refresh token. Its
 * `expires_at` is the access token's, which Grok renews itself. Agents with
 * the same account share a quota gate: the login's own user id, else the
 * owner's label, else the agent is an account of its own.
 */
export async function grokLogin(
	home: string,
	agent: { id: string; label?: string },
): Promise<AgentLogin> {
	const file = await readJson<unknown>(join(home, "auth.json")).catch(
		() => undefined, // being written: the next look sees it
	);
	const entry = Object.values(isObj(file) ? file : {}).find(
		(e) => isObj(e) && typeof e.refresh_token === "string" && e.refresh_token,
	);
	if (!isObj(entry)) return { loggedIn: false };
	const { user_id, email } = entry;
	const saved = await readJson<{ plan?: string }>(planFile(home));
	return {
		loggedIn: true,
		account:
			typeof user_id === "string" && user_id
				? `grok:${user_id}`
				: agent.label
					? `grok-label:${agent.label}`
					: `grok-agent:${agent.id}`,
		...(typeof email === "string" && email && { email }),
		...(saved?.plan && { plan: saved.plan }),
	};
}
