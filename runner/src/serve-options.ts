import { fileURLToPath } from "node:url";
import type { DailyCloud } from "./daily-cloud.ts";
import { defaultPaths, envDir } from "./paths.ts";
import type { RunnerOptions } from "./runner.ts";

/** The checkout this code runs from (the runner app, FOX-68). */
export const APP_DIR = fileURLToPath(new URL("../..", import.meta.url)).replace(
	/\/$/,
	"",
);

/** The Claude cloud task of one repo's daily test (FOX-278): all three or none. */
export const DAILY_CLOUD_ENV = [
	"DAILY_CLOUD_REPO",
	"DAILY_CLOUD_URL",
	"DAILY_CLOUD_TOKEN",
] as const;

/** Its messages name the variable, never its value (one is a token). */
function dailyCloudOf(env: NodeJS.ProcessEnv): DailyCloud | undefined {
	const [repo, url, token] = DAILY_CLOUD_ENV.map((k) => env[k]?.trim());
	if (!repo && !url && !token) return;
	if (!repo || !url || !token)
		throw new Error(`set all of ${DAILY_CLOUD_ENV.join(", ")}, or none`);
	const u = URL.parse(url);
	if (
		u?.protocol !== "https:" &&
		!(u?.protocol === "http:" && u.hostname === "127.0.0.1")
	)
		throw new Error("DAILY_CLOUD_URL is not an https URL");
	if (!/^[\x21-\x7e]+$/.test(token))
		throw new Error("DAILY_CLOUD_TOKEN has characters a token cannot have");
	return { repo, url, token };
}

/**
 * What `serve` runs with, from its environment (the config dir's `env`
 * file already loaded into it): the same on every machine (FOX-68); the
 * name hint from RUNNER_NAME (FOX-106; unset: the host name). RUNNER_ROLE
 * is gone: one left in an old env file is ignored with a warning. Throws
 * on a missing required variable.
 */
export function serveOptions({
	env,
	home,
	warn = console.warn,
}: {
	env: NodeJS.ProcessEnv;
	home: string;
	warn?: (m: string) => void;
}): Omit<RunnerOptions, "onRestart" | "log"> {
	const need = (k: string) => {
		const v = env[k]?.trim();
		if (!v) throw new Error(`missing env ${k}`);
		return v;
	};
	const headers = {
		"CF-Access-Client-Id": need("CF_ACCESS_CLIENT_ID"),
		"CF-Access-Client-Secret": need("CF_ACCESS_CLIENT_SECRET"),
	};
	if (env.RUNNER_ROLE?.trim())
		warn(
			"RUNNER_ROLE is no longer used (FOX-106): the hub names each runner when it is approved; delete it from the env file (RUNNER_NAME sets the name hint)",
		);
	const name = env.RUNNER_NAME?.trim();
	const claudeConfigDir = envDir(env, "CLAUDE_CONFIG_DIR", home);
	const repoRoot = envDir(env, "RUNNER_REPO_ROOT", home);
	const dailyCloud = dailyCloudOf(env);
	return {
		paths: defaultPaths(env, home),
		...(name && { name }),
		...(claudeConfigDir && { claudeConfigDir }),
		...(repoRoot && { repoRoot }),
		...(dailyCloud && { dailyCloud }),
		// No repo list (FOX-128): the hub pushes its own.
		hubUrl: need("HUB_URL"),
		hubHeaders: () => headers,
		claude: { bin: env.CLAUDE_BIN || "claude" },
		app: { dir: APP_DIR },
	};
}
