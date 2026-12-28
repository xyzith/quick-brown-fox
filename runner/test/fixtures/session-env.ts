/**
 * What environment the runner gives a session's claude (FOX-83): run the
 * session's claude through `env-dump-claude.mjs`, which writes the env it
 * got to a dump dir, then read it back with `sessionEnv`.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClaudeCommand } from "../../src/sessions.ts";
import { waitFor } from "./util.ts";

const DUMP = fileURLToPath(new URL("./env-dump-claude.mjs", import.meta.url));
/** The real claude logged out, but `auth …` answered from a login dir (split-auth-claude.mjs). */
export const SPLIT_AUTH_CLAUDE = fileURLToPath(
	new URL("./split-auth-claude.mjs", import.meta.url),
);
/** The fake claude (fake-claude.mjs). */
export const FAKE_CLAUDE = fileURLToPath(
	new URL("./fake-claude.mjs", import.meta.url),
);

/**
 * The Runner's `claude` option for running `bin` (with `prefixArgs`) as the
 * session's claude, its env written to `dir` first.
 */
export const envDumpClaude = (
	dir: string,
	bin: string,
	prefixArgs: string[] = [],
): ClaudeCommand => ({
	bin: process.execPath,
	prefixArgs: [DUMP, dir, bin, ...prefixArgs],
});

/** The env the session `sid`'s claude got (once written to `dir`). */
export const sessionEnv = (dir: string, sid: string, ms?: number) =>
	waitFor(
		() =>
			readFile(join(dir, `${sid}.json`), "utf8")
				.then((t) => JSON.parse(t) as Record<string, string>)
				.catch(() => undefined),
		`the env of ${sid}`,
		ms,
	);
