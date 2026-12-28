import { lstat, mkdir, readlink, rm, symlink } from "node:fs/promises";
import { join } from "node:path";

/**
 * What a runner's own claude config dir shares with `~/.claude` (FOX-107):
 * the owner's settings, instructions and extensions, so every runner on a
 * machine runs with one setup. Everything else stays the dir's own: the
 * login (`.credentials.json`), `.claude.json` (the account, and with it
 * user-scope MCP servers), transcripts (`projects/`) and claude's run
 * state (sessions, todos, shell snapshots, caches, history).
 */
export const SHARED_CLAUDE_ENTRIES = [
	"settings.json",
	"CLAUDE.md",
	"plugins",
	"skills",
	"agents",
	"commands",
	"hooks",
	"output-styles",
	"keybindings.json",
] as const;

/**
 * Links each shared entry that exists in `shared` into `dir` (made 0700 if
 * missing). A symlink already there is pointed at `shared` again; anything
 * else of that name is the dir's own and is left alone with a warning.
 */
export async function linkSharedConfig(
	dir: string,
	shared: string,
	log: (m: string) => void,
): Promise<void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	for (const name of SHARED_CLAUDE_ENTRIES) {
		const from = join(shared, name);
		const at = join(dir, name);
		if (!(await lstat(from).catch(() => undefined))) continue;
		const here = await lstat(at).catch(() => undefined);
		if (here && !here.isSymbolicLink()) {
			log(
				`claude config: ${at} is not a link to ${from}; left as it is (delete it to share ${name})`,
			);
			continue;
		}
		if (here && (await readlink(at)) === from) continue;
		if (here) await rm(at);
		await symlink(from, at);
	}
}
