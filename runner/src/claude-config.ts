import { createHash } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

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
 * What claude writes itself but never replaces by rename: made when missing and
 * mounted one by one, so a session cannot put a link in its place, through
 * which a claude outside the sandbox would write.
 */
export const CLAUDE_STATE_DIRS = [
	"sessions",
	"todos",
	"tasks",
	"teams",
	"jobs",
	"plans",
	"file-history",
	"paste-cache",
	"image-cache",
	"uploads",
	"debug",
	"cache",
	"downloads",
	"telemetry",
	"statsig",
	"backups",
];
export const CLAUDE_STATE_FILES = { "history.jsonl": "" };
/** Made when missing: a sandboxed session could else put its own there (FOX-316). */
const CLAUDE_DIRS = [
	"plugins",
	"skills",
	"agents",
	"commands",
	"hooks",
	"output-styles",
	"rules",
	"workflows",
	"themes",
	"agent-memory",
];
const CLAUDE_FILES = {
	"settings.json": "{}\n",
	"settings.local.json": "{}\n",
	"keybindings.json": '{ "bindings": [] }\n',
	"CLAUDE.md": "",
};

/** What of a claude config dir no session may change, as made by `fill`. */
export const CLAUDE_SETTINGS = [...CLAUDE_DIRS, ...Object.keys(CLAUDE_FILES)];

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
	fill(dir, CLAUDE_STATE_DIRS, CLAUDE_STATE_FILES);
}

/**
 * Gives `dir` (made 0700 if missing) the shared entries of `shared`: a copy of
 * each file, and for a directory a real one holding a link per child
 * (claude's plugin lists: a copy, always the shared one). Never a
 * link at the top (FOX-316): it cannot be mounted read-only, so a sandboxed
 * session could put a file of its own there, which claude obeys outside too.
 * A link of that name is replaced; what else was there and is not ours is the
 * dir's own and is left alone with a warning.
 *
 * Returns what brings it up to date again, called before each run. `record`
 * keeps the hash of each copy: one changed since (settings saved in a chat of
 * this account) is saved as `<name>.replaced-<time>` first.
 */
export async function shareConfig(
	dir: string,
	shared: string,
	log: (m: string) => void,
	record: string,
): Promise<() => void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const copied = readRecord(record);
	const own = new Set<string>();
	const leave = (at: string, from: string) => {
		if (own.has(at)) return;
		own.add(at);
		log(
			`claude config: ${at} is not from ${from}; left as it is (delete it to share that one)`,
		);
	};
	const copyFile = (name: string) => {
		const from = join(shared, name);
		const at = join(dir, name);
		const text = readFileSync(from);
		const hash = sha256(text);
		const here = look(at);
		const now = here?.isFile() ? readFileSync(at) : undefined;
		if (here && !here.isSymbolicLink() && !now?.equals(text)) {
			const was = copied[name];
			if (!now || was === undefined) return leave(at, from);
			if (sha256(now) !== was) {
				const aside = `${at}.replaced-${Date.now()}`;
				writeFileSync(aside, now, { flag: "wx", mode: 0o600 });
				log(`claude config: ${at} was changed; saved as ${aside}`);
			}
		}
		if (copied[name] !== hash) {
			copied[name] = hash;
			writeFileSync(record, JSON.stringify(copied), { mode: 0o600 });
		}
		if (now?.equals(text)) return;
		// In place, never by rename: that takes the read-only mount off the file
		// in every sandbox that runs now.
		if (now) return writeFileSync(at, text);
		if (here) unlinkSync(at);
		writeFileSync(at, text, { flag: "wx", mode: 0o600 });
	};
	const linkChildren = (name: string) => {
		const from = join(shared, name);
		const at = join(dir, name);
		if (look(at)?.isSymbolicLink()) unlinkSync(at);
		tryMake(() => mkdirSync(at));
		if (!look(at)?.isDirectory()) return leave(at, from);
		const wanted = new Set(readdirSync(from));
		// claude replaces its plugin lists by rename, a link with them: copies.
		if (name === "plugins")
			for (const e of [...wanted]) {
				if (!statSync(join(from, e), { throwIfNoEntry: false })?.isFile())
					continue;
				wanted.delete(e);
				const text = readFileSync(join(from, e));
				const now = look(join(at, e));
				if (now?.isFile() && readFileSync(join(at, e)).equals(text)) continue;
				if (now) rmSync(join(at, e), { recursive: true });
				writeFileSync(join(at, e), text, { mode: 0o600 });
			}
		for (const e of readdirSync(at)) {
			const link = look(join(at, e))?.isSymbolicLink()
				? readlinkSync(join(at, e))
				: undefined;
			if (link === undefined) {
				if (wanted.delete(e)) leave(join(at, e), join(from, e));
			} else if (link === join(from, e) && wanted.has(e)) wanted.delete(e);
			else if (wanted.has(e) || dirname(link) === from) unlinkSync(join(at, e));
		}
		for (const e of wanted) symlinkSync(join(from, e), join(at, e));
	};
	const share = () => {
		for (const name of SHARED_CLAUDE_ENTRIES) {
			const from = statSync(join(shared, name), { throwIfNoEntry: false });
			if (from?.isDirectory()) linkChildren(name);
			else if (from) copyFile(name);
		}
	};
	share();
	return share;
}

const look = (p: string) => lstatSync(p, { throwIfNoEntry: false });
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function readRecord(record: string): Record<string, string> {
	try {
		return JSON.parse(readFileSync(record, "utf8"));
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw e;
	}
}
