import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	badProposal,
	badRepoSettings,
	type DeployProposal,
	isRepoConfig,
	REPO_STALE,
	type Repo,
	type RepoConfig,
} from "@fox/shared";

/** A refused repo write; `status` is the API's answer. */
export class RepoError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 409 = 400,
	) {
		super(message);
	}
}

/** The repos table (FOX-128); hub migration `0004-repos-json` makes it too. */
export const REPOS_TABLE = `
	CREATE TABLE IF NOT EXISTS repos (
		name TEXT PRIMARY KEY,
		path TEXT NOT NULL UNIQUE,
		url TEXT NOT NULL DEFAULT '',
		deploy TEXT NOT NULL DEFAULT '',
		config TEXT
	)
`;

/**
 * Deploy scripts an agent proposed (FOX-131), one per repo, waiting for the
 * owner. A table of its own, so a proposal never travels with the rows
 * runners read.
 */
const PROPOSALS_TABLE = `
	CREATE TABLE IF NOT EXISTS repo_proposals (
		repo TEXT PRIMARY KEY,
		script TEXT NOT NULL,
		note TEXT NOT NULL
	)
`;

/**
 * The repos whose tests run in the Claude cloud (FOX-322): the hub's own
 * setting, not part of the signed row, since a runner checks each job itself.
 */
const CLOUD_TABLE = `
	CREATE TABLE IF NOT EXISTS repo_cloud (repo TEXT PRIMARY KEY)
`;

/**
 * The repo list in hub.db (FOX-128): each repo's name, path, git URL and
 * deploy script, plus the owner's signed config over them (NULL = an
 * imported, unsigned repo). Read from the table on every use, no cache:
 * what the hub serves and pushes is always the row as stored.
 */
export class RepoStore {
	readonly #db: DatabaseSync;

	constructor(path: string) {
		if (path !== ":memory:") {
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			chmodSync(dirname(path), 0o700);
		}
		this.#db = new DatabaseSync(path);
		this.#db.exec("PRAGMA journal_mode = WAL;");
		this.#db.exec(REPOS_TABLE);
		this.#db.exec(PROPOSALS_TABLE);
		this.#db.exec(CLOUD_TABLE);
	}

	/** Every repo, by name. */
	list(): Repo[] {
		return this.#db
			.prepare(
				"SELECT name, path, url, deploy, config FROM repos ORDER BY name",
			)
			.all()
			.map((r) => {
				const config = r.config == null ? undefined : parseConfig(r.config);
				return {
					name: String(r.name),
					path: String(r.path),
					url: String(r.url),
					deploy: String(r.deploy),
					...(config && { config }),
				};
			});
	}

	get(name: string): Repo | undefined {
		return this.list().find((r) => r.name === name);
	}

	/** A new repo from its signed config (the Repos tab's Add). */
	add(config: unknown): Repo {
		const c = checked(config);
		const repos = this.list();
		if (repos.some((r) => r.name === c.body.name))
			throw new RepoError(`A repo named ${c.body.name} already exists`);
		const taken = repos.find((r) => r.path === c.body.path);
		if (taken)
			throw new RepoError(
				`Repo ${taken.name} already uses path ${c.body.path}`,
			);
		this.#db
			.prepare(
				"INSERT INTO repos (name, path, url, deploy, config) VALUES (?, ?, ?, ?, ?)",
			)
			.run(
				c.body.name,
				c.body.path,
				c.body.url,
				c.body.deploy,
				JSON.stringify(c),
			);
		return this.get(c.body.name) as Repo;
	}

	/**
	 * New signed settings for repo `name` (its page's Save); name and path
	 * stay. Saving a deploy script settles its proposal, so that goes; a Save
	 * that only changes the URL keeps it.
	 */
	put(name: string, config: unknown, version: unknown): Repo {
		const c = checked(config);
		const old = this.get(name);
		if (!old) throw new RepoError(`No repo named ${name}`);
		if (c.body.name !== name) throw new RepoError("A repo cannot be renamed");
		if (c.body.path !== old.path)
			throw new RepoError("A repo's path cannot be changed");
		// Both are undefined for an unsigned repo's first save.
		if (version !== old.config?.id) throw new RepoError(REPO_STALE, 409);
		this.#db
			.prepare(
				"UPDATE repos SET url = ?, deploy = ?, config = ? WHERE name = ?",
			)
			.run(c.body.url, c.body.deploy, JSON.stringify(c), name);
		if (
			c.body.deploy !== old.deploy ||
			c.body.deploy === this.proposal(name)?.script
		)
			this.discard(name);
		return this.get(name) as Repo;
	}

	/** Keep an agent's proposal for repo `name`, in place of any earlier one. */
	propose(name: string, p: { script?: unknown; note?: unknown }) {
		if (!this.get(name)) throw new RepoError(`No repo named ${name}`);
		const bad = badProposal(p);
		if (bad) throw new RepoError(bad);
		this.#db
			.prepare(
				"INSERT OR REPLACE INTO repo_proposals (repo, script, note) VALUES (?, ?, ?)",
			)
			.run(name, String(p.script), String(p.note));
	}

	/** The proposal waiting for the owner, if any. */
	proposal(name: string): DeployProposal | undefined {
		const r = this.#db
			.prepare("SELECT script, note FROM repo_proposals WHERE repo = ?")
			.get(name);
		return r && { script: String(r.script), note: String(r.note) };
	}

	/** Drop the proposal (the owner's Discard); none there is fine. */
	discard(name: string) {
		this.#db.prepare("DELETE FROM repo_proposals WHERE repo = ?").run(name);
	}

	/** Takes repo `name` and its proposal off the list (FOX-134); no runner's clone is touched. */
	remove(name: string) {
		const r = this.#db.prepare("DELETE FROM repos WHERE name = ?").run(name);
		if (!r.changes) throw new RepoError(`No repo named ${name}`);
		this.discard(name);
		this.#db.prepare("DELETE FROM repo_cloud WHERE repo = ?").run(name);
	}

	/** Its tests run in the Claude cloud (FOX-322). */
	cloud(name: string): boolean {
		return (
			this.#db.prepare("SELECT 1 FROM repo_cloud WHERE repo = ?").get(name) !==
			undefined
		);
	}

	setCloud(name: string, on: boolean) {
		if (!this.get(name)) throw new RepoError(`No repo named ${name}`);
		this.#db
			.prepare(
				on
					? "INSERT OR IGNORE INTO repo_cloud (repo) VALUES (?)"
					: "DELETE FROM repo_cloud WHERE repo = ?",
			)
			.run(name);
	}

	close() {
		this.#db.close();
	}
}

/** The shape check of a config the page sent (the hub cannot check its signature). */
function checked(config: unknown): RepoConfig {
	const bad = isRepoConfig(config)
		? badRepoSettings(config.body)
		: "not a signed repo config";
	if (bad) throw new RepoError(`Bad repo settings: ${bad}`);
	return config as RepoConfig;
}

/** A stored config; one the hub cannot read is served as unsigned (no clone, no deploy). */
function parseConfig(text: unknown): RepoConfig | undefined {
	try {
		return JSON.parse(String(text)) as RepoConfig;
	} catch {
		return undefined;
	}
}

/** A fixed list (tests) or the store (read on every use). */
export type RepoSource = readonly Repo[] | { list(): Repo[] };

export const listRepos = (s: RepoSource | undefined): readonly Repo[] =>
	!s ? [] : Array.isArray(s) ? s : (s as { list(): Repo[] }).list();
