import type { RepoConfig } from "./repo-config.ts";

/**
 * The repos the web UI offers and the hub accepts for tickets: name → a
 * path relative to the home dir, the same on every runner (each expands it
 * with its own repo root: `repoDir`). Since FOX-128 the list lives in
 * hub.db (the Repos tab adds them); the hub pushes it to every runner and
 * the page reads it from /admin/api/repos. Tickets store the name.
 */
export interface Repo {
	name: string;
	/**
	 * Relative to the home dir (`work/fox`). An absolute path is taken
	 * as it is on every runner (tests' temp dirs).
	 */
	path: string;
	/** The git URL a runner clones it from (remote fox-sync); "" = none yet. */
	url?: string;
	/** The deploy script 驗收 runs (bash); "" = no deploy. */
	deploy?: string;
	/** The owner's signature over url, path and deploy; none = unsigned. */
	config?: RepoConfig;
}

/**
 * Where the old repo list file is (Node only): hub migration
 * `0004-repos-json` imports it into hub.db once (FOX-128).
 */
export function reposFile(
	env: Record<string, string | undefined>,
	home: string,
): string {
	const f = env.FOX_REPOS?.trim();
	if (!f) return `${home}/.config/fox/repos.json`;
	// "~/x" and relative paths are under home (an env file does not expand ~).
	if (f.startsWith("/")) return f;
	return `${home}/${f.replace(/^~\//, "")}`;
}

/**
 * The old repo list from its file (Node callers pass `readFileSync`). A missing
 * file is an empty list plus a warning; a bad one throws. An entry in the
 * old format (absolute `path`) is read with this home: a path under it
 * becomes relative (and a warning asks for the new format).
 */
export function loadRepos(
	env: Record<string, string | undefined>,
	home: string,
	read: (file: string, enc: "utf8") => string,
	warn: (m: string) => void,
): Repo[] {
	const file = reposFile(env, home);
	try {
		return parseRepos(read(file, "utf8"), file, home, warn);
	} catch (e) {
		if ((e as { code?: string }).code !== "ENOENT") throw e;
		warn(`no ${file}: the repo list is empty, every ticket repo is refused`);
		return [];
	}
}

const trimSlash = (p: string) => p.replace(/(.)\/+$/, "$1");

/** `p` under `home` as a relative path, if it is under it. */
function underHome(p: string, home: string | undefined): string | undefined {
	if (!home) return undefined;
	const h = trimSlash(home);
	return p.startsWith(`${h}/`) ? p.slice(h.length + 1) : undefined;
}

/**
 * A repo list from its JSON text; throws saying what is wrong. `home`
 * turns old-format entries (an absolute `path`) into the new one: a path
 * under this home becomes relative.
 */
export function parseRepos(
	text: string,
	source = "repo list",
	home?: string,
	warn?: (m: string) => void,
): Repo[] {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch (e) {
		throw new Error(`${source}: ${(e as Error).message}`);
	}
	if (!Array.isArray(data)) throw new Error(`${source}: not a JSON array`);
	let old = false;
	const out = data.map((r, i): Repo => {
		const bad = () =>
			new Error(
				`${source}: entry ${i} must be {name, path} with path relative to the home dir`,
			);
		if (typeof r?.name !== "string" || !r.name) throw bad();
		const ok = (p: unknown): p is string =>
			typeof p === "string" &&
			Boolean(p.trim()) &&
			!p.split("/").includes("..");
		if (!ok(r?.path)) throw bad();
		const path = trimSlash(r.path.trim());
		if (!path.startsWith("/"))
			return { name: r.name, path: path.replace(/^\.\//, "") };
		const rel = underHome(path, home);
		if (rel) old = true;
		return { name: r.name, path: rel || path };
	});
	if (old)
		warn?.(
			`${source}: old format (absolute path); write each entry as {name, path} with path relative to the home dir`,
		);
	for (const k of ["name", "path"] as const) {
		const seen = new Set<string>();
		for (const r of out) {
			const v = r[k];
			if (seen.has(v)) throw new Error(`${source}: ${k} ${v} is listed twice`);
			seen.add(v);
		}
	}
	return out;
}

export function repoByName(
	name: string,
	repos: readonly Repo[],
): Repo | undefined {
	return repos.find((r) => r.name === name);
}

/** Where repo `r` is on a runner whose home dir is `home`. */
export function repoDir(r: Repo, home: string): string {
	return r.path.startsWith("/") ? r.path : `${trimSlash(home)}/${r.path}`;
}

/**
 * The directory a ticket's repo field means on a runner with this home:
 * a listed name → its dir there; anything else (an old ticket's absolute
 * path off the list) as it is.
 */
export function ticketRepoDir(
	repo: string,
	repos: readonly Repo[],
	home: string,
): string {
	const r = repoByName(repo, repos);
	return r ? repoDir(r, home) : repo;
}

/**
 * The listed repo a new session's cwd (relative to the runner's home, as
 * the page sends it) is in: its path or under it (FOX-149).
 */
export function repoOfCwd(
	cwd: unknown,
	repos: readonly Repo[],
): string | undefined {
	if (typeof cwd !== "string") return undefined;
	const c = trimSlash(cwd);
	return repos.find((r) => c === r.path || c.startsWith(`${r.path}/`))?.name;
}

/** The listed repo at absolute dir `dir` on a runner with this home. */
export function repoAtDir(
	dir: string,
	repos: readonly Repo[],
	home: string,
): Repo | undefined {
	const d = trimSlash(dir);
	return repos.find((r) => repoDir(r, home) === d);
}

/**
 * The listed repo an absolute path stored before FOX-59 (one runner's,
 * under another home) means: the entry whose relative path it ends with, else
 * the one named like its last part. The hub's migration and the runner's
 * check of an old grant use the same rule.
 */
export function repoOfLegacyPath(
	path: string,
	repos: readonly Repo[],
): Repo | undefined {
	if (!path.startsWith("/")) return undefined;
	const p = trimSlash(path);
	return (
		repos.find((r) =>
			r.path.startsWith("/") ? r.path === p : p.endsWith(`/${r.path}`),
		) ?? repos.find((r) => p.slice(p.lastIndexOf("/") + 1) === r.name)
	);
}

/** Why `repo` is refused as a ticket repo, or undefined if it is a listed name. */
export function offListRepo(
	repo: string,
	repos: readonly Repo[],
): string | undefined {
	if (repoByName(repo, repos)) return undefined;
	return `repo ${repo} is not on the repo list (${
		repos.map((r) => r.name).join(", ") || "empty"
	}); give a listed repo name, or add it in the Repos tab`;
}
