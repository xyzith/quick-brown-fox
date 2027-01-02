import { execFile } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	statSync,
	watch,
	writeFileSync,
} from "node:fs";
import { copyFile, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, normalize, relative } from "node:path";
import { promisify } from "node:util";
import {
	CLAUDE_SETTINGS,
	CLAUDE_STATE_DIRS,
	CLAUDE_STATE_FILES,
	fill,
	fillClaudeConfig,
	SHARED_CLAUDE_ENTRIES,
	tryMake,
} from "./claude-config.ts";
import { SHARED_GIT_DIRS } from "./git-hooks.ts";

const exec = promisify(execFile);

/**
 * The bubblewrap sandbox that ticket sessions, the weekly check and a repo's
 * `.fox/` scripts run in (FOX-316). What it hides, protects and leaves
 * writable, and why: Sandbox in `.claude/rules/runner.md`.
 */

/** Runner env that is a secret, or a way to something outside the sandbox. */
const STRIP_ENV =
	/^(CF_ACCESS_.*|HUB_URL|SSH_AUTH_SOCK|SSH_AGENT_PID|DBUS_.*|XDG_RUNTIME_DIR|WSL_INTEROP|WAYLAND_DISPLAY|GH_TOKEN|GITHUB_TOKEN|INVOCATION_ID|NOTIFY_SOCKET|JOURNAL_STREAM|LISTEN_.*)$/;

/** Secrets under home: dirs shown empty, files shown unreadable. */
const HIDDEN_DIRS = [
	".ssh",
	".gnupg",
	".cloudflared",
	".config/gh",
	".config/fox",
	".config/fox-runner",
	".local/state/fox",
	".local/state/fox-runner",
	"backup/fox-hub",
];
const HIDDEN_FILES = [
	".config/fox.env",
	".config/git/credentials",
	".git-credentials",
	".netrc",
];

/** Package caches a session may fill; cargo's only when `~/.cargo` exists. */
const CACHES = [".npm", ".cache", ".cargo/registry", ".cargo/git"];

/** Where playwright keeps the browsers it starts. */
const BROWSERS = ".cache/ms-playwright";

/**
 * What claude itself writes in its config dir. Anything else there may be
 * something claude runs or obeys later, outside the sandbox: read-only.
 */
const CLAUDE_STATE =
	/^(\.credentials\.json|\.claude\.json|sessions|session-env|shell-snapshots|todos|tasks|teams|jobs|plans|history\.jsonl|file-history|paste-cache|image-cache|uploads|debug|cache|downloads|telemetry|statsig|stats-cache\.json|backups|\.last-.*|.*\.lock)$/;
/** Grok's CLAUDE_STATE_DIRS, with every other dir its home has. */
const GROK_STATE_DIRS = [
	"fox",
	"sessions",
	"logs",
	"memtrace",
	"process-records",
	"upload_queue",
];
/**
 * What Grok runs or obeys in its home, made when missing: what its own
 * sandbox closes (its docs, user-guide/18-sandbox.md), and its workflows,
 * personas and plugins.
 */
const GROK_DIRS = [
	"hooks",
	"skills",
	"commands",
	"rules",
	"plugins",
	"installed-plugins",
	"marketplace-cache",
	"extensions",
	"agents",
	"roles",
	"personas",
	"workflows",
	"bundled",
	"bundles",
	"docs",
	"vendor",
	".claude",
];
const GROK_FILES = {
	"config.toml": "",
	"managed_config.toml": "",
	"requirements.toml": "",
	"sandbox.toml": "",
	"trusted_folders.toml": "",
	"pager.toml": "",
	"keybindings.toml": "",
	"workspaced.toml": "",
	"hooks-paths": "",
	"mcp.json": "{}\n",
	"lsp.json": "{}\n",
	"AGENTS.md": "",
	"CLAUDE.md": "",
};
/** Its notes for later sessions, the owner's chats too: each run gets its own. */
const GROK_MEMORY = ["memory", "memory-v2"];
/** All a session of another Grok home needs of `~/.grok`: the program. */
const GROK_PROGRAM = ["bin", "downloads"];

export interface Box {
	cwd: string;
	/** Host dir that is its temp dir. */
	tmp: string;
	/** The worktree it works in: writable, and git can commit in it. */
	tree?: string;
	/** More it may write / see of what is hidden. */
	rw?: string[];
	ro?: string[];
	/** The config dir of the agent CLI it runs. */
	claudeDir?: string;
	grokDir?: string;
	/** Where its own copy of `.claude.json` is made (with claudeDir). */
	claudeJson?: string;
}

export interface Boxed {
	bin: string;
	args: string[];
	env: NodeJS.ProcessEnv;
}

/**
 * Calls `lost` when a program outside replaces a settings entry of the agent
 * config dir of `box` by rename, as claude does when it saves settings.json:
 * the read-only mount went with the old file, so the session can now write
 * the new one, until it is started again.
 */
export function watchSettings(box: Box, lost: (path: string) => void) {
	const dir = box.claudeDir ?? box.grokDir;
	if (!dir) return;
	const names = box.claudeDir
		? CLAUDE_SETTINGS
		: [...GROK_DIRS, ...Object.keys(GROK_FILES)];
	return watch(dir, { persistent: false }, (type, name) => {
		if (type === "rename" && name && names.includes(name))
			lost(join(dir, name));
	});
}

type Bind = (
	how: "--bind" | "--ro-bind" | "--ro-bind-try",
	p: string,
	at?: string,
) => void;

const real = (p: string) => (existsSync(p) ? realpathSync(p) : p);
const inside = (dir: string, p: string) => p === dir || p.startsWith(`${dir}/`);

/**
 * Why `names` in `dir`, which a session can write, cannot be protected: a
 * link cannot be mounted over, so a session could put its own file in place,
 * or did, for a program outside to write through.
 */
function linkProblem(dir: string, names: string[]): string | undefined {
	const link = names.find((n) =>
		lstatSync(join(dir, n), { throwIfNoEntry: false })?.isSymbolicLink(),
	);
	return (
		link &&
		`${join(dir, link)} is a link, which a sandboxed session could replace: put the real file or directory there`
	);
}

/** Of a claude config dir, what a session must not change: all but claude's state. */
const isProtected = (e: string) =>
	e === ".claude.json" || !CLAUDE_STATE.test(e);

/** The git dirs of the checkout at `top`: its own, and the shared one. */
async function gitDirs(top: string) {
	const { stdout } = await exec("git", [
		"-C",
		top,
		"rev-parse",
		"--path-format=absolute",
		"--git-dir",
		"--git-common-dir",
	]);
	const [own = "", common = ""] = stdout.trim().split("\n").map(real);
	return { own, common };
}

/**
 * Removes `dir`, read-only dirs in it too: tools make those (a Go module
 * cache), and what a sandbox left must not stop its session's cleanup.
 */
export async function removeTree(dir: string): Promise<void> {
	const go = () => rm(dir, { recursive: true, force: true, maxRetries: 5 });
	await go().catch(async (e: NodeJS.ErrnoException) => {
		if (e.code !== "EACCES") throw e;
		await exec("chmod", ["-R", "u+rwX", dir]);
		await go();
	});
}

/**
 * A temp dir for one sandboxed run, removed however it ends (FOX-299).
 * A short name: tests open unix sockets in there, whose paths are limited.
 */
export async function withTmp<T>(run: (tmp: string) => Promise<T>): Promise<T> {
	const tmp = await mkdtemp(join(tmpdir(), "fxt-"));
	try {
		return await run(tmp);
	} finally {
		// A failed removal must not cost the run its result.
		await removeTree(tmp).catch((e) =>
			console.error(`could not remove the temp dir ${tmp}:`, e),
		);
	}
}

export class Sandbox {
	readonly #home: string;
	readonly #configDir: string;
	readonly #stateDir: string;
	readonly #ownClaudeDir: string | undefined;

	constructor(o: {
		home: string;
		configDir: string;
		stateDir: string;
		/** The runner's own claude config dir, if it has one (FOX-107). */
		ownClaudeDir?: string;
	}) {
		this.#home = real(o.home);
		this.#configDir = real(o.configDir);
		this.#stateDir = real(o.stateDir);
		this.#ownClaudeDir = o.ownClaudeDir;
	}

	/** Claude's config dir when nothing names another. */
	get claudeDir() {
		return join(this.#home, ".claude");
	}

	/** The one socket a sandboxed session reaches (`FOX_RUNNER_STATE`). */
	get socketDir() {
		return join(this.#stateDir, "box");
	}

	/** Why this machine cannot sandbox anything, if it cannot. */
	async problem(): Promise<string | undefined> {
		try {
			await exec("bwrap", [...BASE, "true"], { timeout: 10_000 });
		} catch (e) {
			const { code, stderr, message } = e as NodeJS.ErrnoException & {
				stderr?: string;
			};
			return code === "ENOENT"
				? "bubblewrap is not installed (no bwrap on PATH)"
				: `bubblewrap cannot create a sandbox: ${stderr?.trim() || message}`;
		}
		const dir = this.claudeDir;
		return (
			linkProblem(join(this.#home, ".cache"), ["ms-playwright"]) ??
			(this.#ownClaudeDir || !existsSync(dir)
				? undefined
				: linkProblem(dir, readdirSync(dir)))
		);
	}

	/**
	 * What to spawn so that `bin args` runs in `box`. Throws when the machine
	 * cannot: nothing falls back to running outside.
	 */
	async wrap(
		bin: string,
		args: string[],
		env: NodeJS.ProcessEnv,
		box: Box,
	): Promise<Boxed> {
		const why = await this.problem();
		if (why) throw new Error(why);
		const out: NodeJS.ProcessEnv = {};
		for (const [k, v] of Object.entries(env))
			if (!STRIP_ENV.test(k)) out[k] = v;
		out.TMPDIR = this.#sharesTmp ? real(box.tmp) : "/tmp";
		return {
			bin: "bwrap",
			args: [...(await this.#mounts(box)), "--", bin, ...args],
			env: out,
		};
	}

	/**
	 * What to spawn for a repo's own script: bash with `args` in the checkout
	 * `top`. What it leaves running ends with it (or with the runner): that
	 * would keep its output open, and its port taken.
	 */
	async script(
		top: string,
		args: string[],
		env: NodeJS.ProcessEnv,
		tmp: string,
	): Promise<Boxed> {
		const b = await this.wrap("bash", args, env, { cwd: top, tree: top, tmp });
		return { ...b, args: ["--die-with-parent", ...b.args] };
	}

	/** A path as a sandboxed session names it → the same file outside. */
	outside(path: string, tmp: string): string {
		const p = normalize(path);
		return this.#sharesTmp || !inside("/tmp", p)
			? p
			: join(tmp, relative("/tmp", p));
	}

	/**
	 * The real path of a file a session names for the runner to read. Links
	 * are followed out here, where nothing is hidden: refused unless it ends
	 * in the session's `/tmp` or one of its `dirs`.
	 */
	async readable(path: string, tmp: string, dirs: string[]): Promise<string> {
		const at = await realpath(this.outside(path, tmp)).catch(() => {
			throw new Error(`cannot read the image ${path}`);
		});
		const own = [this.#sharesTmp ? "/tmp" : tmp, ...dirs];
		if (!own.some((d) => inside(real(d), at)))
			throw new Error(
				`${path} is not in your worktree, /tmp or $FOX_ART_DIR: copy it there first`,
			);
		return at;
	}

	/**
	 * A runner whose own state is under /tmp (tests): what the sandbox needs
	 * of it would vanish under a private /tmp.
	 */
	get #sharesTmp() {
		return inside("/tmp", this.#stateDir);
	}

	async #mounts(box: Box): Promise<string[]> {
		const home = this.#home;
		const m = [...BASE];
		const bind: Bind = (how, p, at = p) => m.push(how, p, at);
		const sealed: string[] = [];
		/** Shows `dir` empty (a file: unreadable); binds made in it later stay writable. */
		const hide = (dir: string) => {
			const at = real(dir);
			if (sealed.includes(at) || !existsSync(at)) return;
			if (!statSync(at).isDirectory())
				return bind("--ro-bind", "/dev/null", at);
			m.push("--tmpfs", at);
			sealed.push(at);
		};

		// Names are looked up through /etc/resolv.conf, often a link into /run.
		const resolv = real("/etc/resolv.conf");
		// Its dir, so that a new one shows; never all of /run.
		if (inside("/run", resolv))
			bind("--ro-bind", dirname(resolv) === "/run" ? resolv : dirname(resolv));
		if (existsSync("/mnt/wslg")) m.push("--tmpfs", "/mnt/wslg");

		const tmp = real(box.tmp);
		if (this.#sharesTmp) bind("--bind", "/tmp");
		else bind("--bind", tmp, "/tmp");

		// Entry by entry, on a dir of the sandbox's own: over a file that a
		// program outside replaces (claude does, `.claude.json`), what hides it
		// would be gone, and the new one would show.
		m.push("--tmpfs", home);
		sealed.push(home);
		const secrets: string[] = [];
		for (const e of readdirSync(home, { withFileTypes: true })) {
			const p = join(home, e.name);
			// `.claude.json` (MCP servers, with their tokens) and other accounts'
			// config dirs (FOX-107); a session gets its own back below.
			const secret =
				HIDDEN_FILES.includes(e.name) ||
				(/^\.claude[-.]/.test(e.name) &&
					!(box.claudeDir && real(box.claudeDir) === real(p)));
			if (e.isSymbolicLink()) m.push("--symlink", readlinkSync(p), p);
			else if (!secret) bind("--ro-bind-try", p);
			if (secret) secrets.push(p);
		}
		// Last: one that is a link may lead into another entry.
		for (const p of secrets) hide(p);
		for (const d of HIDDEN_DIRS) hide(join(home, d));
		// Other runners of this machine keep theirs beside these (FOX-107).
		for (const d of [".config", ".local/state"])
			for (const e of existsSync(join(home, d))
				? readdirSync(join(home, d))
				: [])
				if (e.startsWith("fox-runner")) hide(join(home, d, e));
		hide(this.#configDir);
		hide(this.#stateDir);
		for (const f of HIDDEN_FILES) {
			const at = join(home, f);
			if (existsSync(at)) bind("--ro-bind", "/dev/null", real(at));
		}

		const caches = CACHES.map((c) => join(home, c));
		for (const c of caches)
			if (existsSync(dirname(c))) tryMake(() => mkdirSync(c));
		for (const c of caches) if (existsSync(c)) bind("--bind", real(c));
		// The runner itself runs this Chromium (shrink-images.ts).
		// Made when missing: a session could else put its own there.
		const browsers = join(home, BROWSERS);
		tryMake(() => mkdirSync(browsers));
		bind("--ro-bind", real(browsers));

		await this.#agentDirs(box, hide, bind, m);

		if (this.#sharesTmp) bind("--bind", tmp);
		for (const p of box.rw ?? []) bind("--bind", real(p));
		for (const p of box.ro ?? []) if (existsSync(p)) bind("--ro-bind", real(p));
		if (existsSync(this.socketDir)) bind("--ro-bind", this.socketDir);
		if (box.tree) await this.#worktree(real(box.tree), bind);

		for (const dir of sealed) m.push("--remount-ro", dir);
		m.push("--chdir", real(box.cwd));
		return m;
	}

	async #agentDirs(
		box: Box,
		hide: (dir: string) => void,
		bind: Bind,
		m: string[],
	) {
		const shared = this.claudeDir;
		const grok = join(this.#home, ".grok");
		const claudeDir = box.claudeDir && real(box.claudeDir);
		const grokDir = box.grokDir && real(box.grokDir);
		const own = this.#ownClaudeDir;
		if (own && real(own) !== claudeDir) hide(own);
		if (existsSync(shared) && real(shared) !== claudeDir) {
			// Whole, not only the login: claude replaces that file, and a new
			// one would show.
			hide(shared);
			for (const e of [...SHARED_CLAUDE_ENTRIES, "local"]) {
				const p = join(shared, e);
				if (existsSync(p)) bind("--ro-bind", real(p), join(real(shared), e));
			}
		}
		if (existsSync(grok) && real(grok) !== grokDir) {
			hide(grok);
			for (const e of GROK_PROGRAM)
				if (existsSync(join(grok, e))) bind("--ro-bind", join(real(grok), e));
		}
		const refuseLinks = (dir: string, names: string[]) => {
			const why = linkProblem(dir, names);
			if (why) throw new Error(why);
		};
		if (claudeDir) {
			fillClaudeConfig(claudeDir);
			const entries = readdirSync(claudeDir);
			refuseLinks(claudeDir, entries);
			const kept = entries.filter(isProtected);
			bind("--bind", claudeDir);
			for (const e of [
				...CLAUDE_STATE_DIRS,
				...Object.keys(CLAUDE_STATE_FILES),
			])
				bind("--bind", join(claudeDir, e));
			// Of the transcripts its own project's: the others' dirs hold the
			// memory that claude loads in the owner's chats.
			const project = join(
				claudeDir,
				"projects",
				real(box.cwd).replace(/[^A-Za-z0-9]/g, "-"),
			);
			mkdirSync(project, { recursive: true, mode: 0o700 });
			// "try": another claude's temp file may be gone by now.
			for (const e of kept)
				if (e !== ".claude.json") bind("--ro-bind-try", join(claudeDir, e));
			bind("--ro-bind", dirname(project));
			bind("--bind", project);
			// Shell code each session sources: never another session's.
			for (const e of ["shell-snapshots", "session-env"]) {
				mkdirSync(join(claudeDir, e), { recursive: true, mode: 0o700 });
				m.push("--tmpfs", join(claudeDir, e));
			}
			// It names MCP servers, i.e. commands to run, and claude writes it
			// all the time: each session gets a copy of its own.
			if (box.claudeJson) {
				const at = await this.#copyClaudeJson(claudeDir, box.claudeJson);
				if (existsSync(box.claudeJson)) bind("--bind", box.claudeJson, at);
			}
		}
		if (grokDir) {
			const kept = [...GROK_DIRS, ...Object.keys(GROK_FILES)];
			fill(grokDir, GROK_DIRS, GROK_FILES);
			fill(grokDir, GROK_STATE_DIRS, {});
			refuseLinks(grokDir, readdirSync(grokDir));
			bind("--bind", grokDir);
			for (const e of readdirSync(grokDir, { withFileTypes: true }))
				if (e.isDirectory() && !e.name.endsWith(".lock"))
					bind("--bind", join(grokDir, e.name));
			for (const e of kept) {
				const p = join(grokDir, e);
				if (!existsSync(p)) continue;
				// Grok unpacks its rg and built-in skills into its home at its
				// first run, which it cannot here: lend it the machine's.
				const own = join(grok, e);
				const lend =
					["vendor", "bundled"].includes(e) &&
					readdirSync(p).length === 0 &&
					existsSync(own);
				bind("--ro-bind", lend ? real(own) : p, p);
			}
			for (const e of GROK_MEMORY) {
				tryMake(() => mkdirSync(join(grokDir, e)));
				m.push("--tmpfs", join(grokDir, e));
			}
		}
	}

	/**
	 * Copies the `.claude.json` of `claudeDir` (its real path) to `to`, if
	 * there is one; returns where claude reads it: beside `~/.claude`, but
	 * inside any other config dir.
	 */
	async #copyClaudeJson(claudeDir: string, to: string): Promise<string> {
		const dir = claudeDir === real(this.claudeDir) ? this.#home : claudeDir;
		const from = real(join(dir, ".claude.json"));
		// Missing in a config dir of its own, a session could else put one there.
		if (inside(claudeDir, from))
			tryMake(() => writeFileSync(from, "{}\n", { flag: "wx", mode: 0o600 }));
		if (existsSync(from)) await copyFile(from, to);
		return from;
	}

	/**
	 * `tree` writable, and of its repo's `.git` what a commit needs. The rest
	 * of `.git` (config, hooks, other worktrees) says what git runs, outside
	 * too; so do the files that name a worktree's git dir.
	 */
	async #worktree(tree: string, bind: Bind) {
		const { own, common } = await gitDirs(tree);
		bind("--bind", tree);
		if (existsSync(common)) bind("--ro-bind", common);
		for (const d of SHARED_GIT_DIRS)
			if (existsSync(join(common, d))) bind("--bind", join(common, d));
		if (own === common) return;
		if (dirname(own) !== join(common, "worktrees"))
			throw new Error(`${tree}: ${own} is not a worktree of ${common}`);
		bind("--bind", own);
		fill(own, [], { "config.worktree": "" });
		for (const p of [
			join(own, "config.worktree"),
			join(tree, ".git"),
			join(own, "commondir"),
			join(own, "gitdir"),
		])
			bind("--ro-bind", p);
	}
}

/** The system read-only, no process or service of the host in reach. */
const BASE = [
	"--ro-bind",
	"/",
	"/",
	"--dev",
	"/dev",
	"--proc",
	"/proc",
	"--unshare-pid",
	"--unshare-ipc",
	"--tmpfs",
	"/run",
];
