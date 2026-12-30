import {
	lstatSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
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

/** Made when missing: a sandboxed session could else put its own there (FOX-316). */
const CLAUDE_DIRS = [
	"plugins",
	"skills",
	"agents",
	"commands",
	"hooks",
	"output-styles",
	"rules",
];
const CLAUDE_FILES = {
	"settings.json": "{}\n",
	"settings.local.json": "{}\n",
	"keybindings.json": '{ "bindings": [] }\n',
	"CLAUDE.md": "",
};

/** `make`, unless the thing is there or this home cannot be written. */
export function tryMake(make: () => void) {
	try {
		make();
	} catch (e) {
		const { code } = e as NodeJS.ErrnoException;
		if (code !== "EEXIST" && code !== "EROFS") throw e;
	}
}

export function fill(
	dir: string,
	dirs: string[],
	files: Record<string, string>,
) {
	for (const d of dirs) tryMake(() => mkdirSync(join(dir, d)));
	for (const [f, text] of Object.entries(files))
		tryMake(() => writeFileSync(join(dir, f), text, { flag: "wx" }));
}

/** Makes what of the owner's setup is missing in a claude config dir (empty). */
export function fillClaudeConfig(dir: string) {
	tryMake(() => mkdirSync(dir, { mode: 0o700 }));
	fill(dir, CLAUDE_DIRS, CLAUDE_FILES);
}

/**
 * Links each shared entry that exists in `shared` into `dir` (made 0700 if
 * missing). A symlink already there is pointed at `shared` again; anything
 * else of that name is the dir's own and is left alone with a warning.
 *
 * Returns what puts those links back (FOX-316): a sandboxed session can
 * write in `dir`, so it could put a file of its own, which claude obeys
 * outside the sandbox too, in the place of a link. `record` keeps the linked
 * names across restarts, to tell such a file from the owner's.
 */
export async function linkSharedConfig(
	dir: string,
	shared: string,
	log: (m: string) => void,
	record: string,
): Promise<() => void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const linked = new Set(readNames(record));
	const link = (name: string) => {
		const from = join(shared, name);
		const at = join(dir, name);
		const here = lstatSync(at, { throwIfNoEntry: false });
		if (here?.isSymbolicLink() && readlinkSync(at) === from) return;
		if (here && !here.isSymbolicLink())
			log(`claude config: ${at} was a link to ${from}; moved aside`);
		if (here?.isSymbolicLink()) unlinkSync(at);
		else if (here) renameSync(at, `${at}.replaced-${Date.now()}`);
		symlinkSync(from, at);
	};
	for (const name of SHARED_CLAUDE_ENTRIES) {
		const from = join(shared, name);
		const at = join(dir, name);
		if (!lstatSync(from, { throwIfNoEntry: false })) continue;
		const here = lstatSync(at, { throwIfNoEntry: false });
		if (here && !here.isSymbolicLink() && !linked.has(name)) {
			log(
				`claude config: ${at} is not a link to ${from}; left as it is (delete it to share ${name})`,
			);
			continue;
		}
		link(name);
		linked.add(name);
	}
	writeFileSync(record, JSON.stringify([...linked]), { mode: 0o600 });
	return () => {
		for (const name of linked) link(name);
	};
}

function readNames(record: string): string[] {
	try {
		return JSON.parse(readFileSync(record, "utf8"));
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw e;
	}
}
