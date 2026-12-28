import { connect } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface RunnerPaths {
	/** Keys and paired devices (mode 700). */
	configDir: string;
	/** Sessions and the control socket (mode 700). */
	stateDir: string;
}

/** The same dirs on every machine, whatever its role (FOX-68). */
export function defaultPaths(
	env: NodeJS.ProcessEnv = process.env,
	home = homedir(),
): RunnerPaths {
	return {
		configDir:
			env.FOX_RUNNER_CONFIG ||
			join(env.XDG_CONFIG_HOME || join(home, ".config"), "fox-runner"),
		stateDir:
			env.FOX_RUNNER_STATE ||
			join(env.XDG_STATE_HOME || join(home, ".local/state"), "fox-runner"),
	};
}

export const controlSocket = (p: RunnerPaths) =>
	join(p.stateDir, "control.sock");

/** Something listens on the unix socket at `path` (a stale file does not). */
export function answers(path: string): Promise<boolean> {
	return new Promise((resolve) => {
		const s = connect(path, () => {
			s.end();
			resolve(true);
		});
		s.on("error", () => resolve(false));
	});
}

/** A dir named in the env file (FOX-107): absolute, or `~/…` under home. */
export function envDir(
	env: NodeJS.ProcessEnv,
	key: string,
	home = homedir(),
): string | undefined {
	const v = env[key]?.trim();
	return v ? resolve(home, v.replace(/^~(?=\/|$)/, home)) : undefined;
}
