/**
 * FOX-223: a runner's claude whose `claude update` a test controls and
 * watches (fixtures/update-claude.mjs).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RunnerOptions } from "../../src/runner.ts";

const UPDATE_CLAUDE = fileURLToPath(
	new URL("./update-claude.mjs", import.meta.url),
);

export interface ClaudeUpdateRun {
	pid: number;
	/** When it started, on a clock that never steps back. */
	ms: number;
	/** The CLAUDE_CONFIG_DIR it got. */
	configDir: string | null;
}

/** Its control dir `dir`, seeded with version and mode; `claude` is the Runner option. */
export async function claudeUpdates(
	dir: string,
	o: { version: string; next?: string; mode?: "ok" | "fail" | "hang" },
) {
	await mkdir(dir, { recursive: true });
	const set = (name: string, v: string) => writeFile(join(dir, name), v);
	await set("version", o.version);
	await set("mode", o.mode ?? "ok");
	if (o.next) await set("next", o.next);
	const claude: RunnerOptions["claude"] = {
		bin: process.execPath,
		prefixArgs: [UPDATE_CLAUDE, dir],
	};
	return {
		claude,
		/** The version the next successful update installs. */
		release: (version: string) => set("next", version),
		/** Every `claude update` started so far. */
		runs: async (): Promise<ClaudeUpdateRun[]> =>
			(await readFile(join(dir, "updates.jsonl"), "utf8").catch(() => ""))
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l)),
	};
}
