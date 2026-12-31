import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
	checkRepoConfig,
	type Repo,
	type RepoConfigCheck,
	type RepoFile,
	type RepoFilePart,
	type RepoGallery,
	type RepoGalleryRead,
	type RepoInit,
	type RepoLore,
	type RepoLoreFiles,
	type RepoRead,
	repoAtDir,
	repoByName,
	repoDir,
	repoOfLegacyPath,
	type Ticket,
	ticketRef,
	ticketRepoDir,
} from "@fox/shared";
import { oneAtATime } from "../accept.ts";
import { fitting, type Lore, openLore } from "../lore.ts";
import type { Runner } from "../runner.ts";
import { envProblem } from "../self-check.ts";
import { cloneRepo, initRepo } from "../sync.ts";

/** One piece of a file's JSON: quoted again in the answer it at most doubles, and still fits MAX_EVENT. */
const PIECE_CHARS = 400_000;

/** The repo list as this runner has it: where each repo is, its clone and its signed settings. */
export class Repos {
	readonly #r: Runner;
	/** The file being read in pieces, so not every piece reads it from git again; gone after its last one. */
	#inPieces?: { key: string; json: string };

	constructor(r: Runner) {
		this.#r = r;
	}

	/**
	 * The repo list: the hub's, pushed on every connect and change (FOX-128),
	 * or the fixed `repos` option (tests).
	 */
	get list(): readonly Repo[] {
		return this.#r.o.repos ?? this.hubRepos;
	}
	hubRepos: readonly Repo[] = [];
	/** Where the repo list's relative paths are (FOX-107). */
	get root(): string {
		return this.#r.o.repoRoot ?? this.#r.home;
	}
	/** Where a ticket's repo (a listed name, or an old absolute path) is here. */
	dir(repo: string): string {
		return ticketRepoDir(repo, this.list, this.root);
	}
	/** A session cwd from the page: relative to this runner's repo root, or absolute. */
	cwd(cwd: string): string {
		return isAbsolute(cwd) ? cwd : join(this.root, cwd);
	}
	/**
	 * A ticket repo as the hub stores it (FOX-59): a listed name stays; a
	 * dir (absolute or under home) of a listed repo, or an old absolute
	 * path the list maps (repoOfLegacyPath), becomes its name; anything
	 * else is sent as it is (the hub refuses it).
	 */
	repoName(v: unknown): unknown {
		if (typeof v !== "string" || repoByName(v, this.list)) return v;
		return (
			(
				repoAtDir(this.cwd(v), this.list, this.root) ??
				repoOfLegacyPath(v, this.list)
			)?.name ?? v
		);
	}

	/**
	 * This runner's clone of the ticket's repo (a listed name → under this
	 * home; an old absolute path off the list as it is). The self-check
	 * failing for claude or this repo → no refuse: the ticket stays ready,
	 * and the fresh status keeps the hub from sending it here again.
	 */
	async ticketRepo(t: Ticket): Promise<string> {
		// A repo this runner cannot have: a name its own list lacks (its repo
		// list file differs from the hub's), or an old ticket's path off the
		// list that is not here. Reported like a failed self-check, so the
		// hub hands the ticket to another runner; the ticket stays ready.
		if (!repoByName(t.repo, this.list) && !(await this.here(t.repo)))
			this.missing.set(
				t.repo,
				isAbsolute(t.repo)
					? `${t.repo} does not exist (not on the repo list)`
					: "not on this runner's repo list",
			);
		const why = envProblem(await this.#r.agents.selfCheck(), t.repo);
		if (why) {
			this.#r.log(
				`ticket ${ticketRef(t.id)} not started here (stays ready): ${why}`,
			);
			throw new Error(`Incomplete setup: ${why}`);
		}
		return this.dir(t.repo);
	}

	/**
	 * FOX-128: clone listed repo `name` here if it is not yet (its first
	 * use on this runner), from the hub's settings once this runner checked
	 * the owner's signature on them. Why not, if it could not; undefined
	 * when the clone is there (or the repo is off the list, or the list is
	 * the fixed option, whose clones tests make).
	 */
	async cloneProblem(name: string): Promise<string | undefined> {
		const r = repoByName(name, this.list);
		if (this.#r.o.repos || !r) return undefined;
		// One at a time: a clone still being made is no clone yet.
		return oneAtATime(`clone:${repoDir(r, this.root)}`, () => this.#clone(r));
	}

	async #clone(r: Repo): Promise<string | undefined> {
		if (existsSync(repoDir(r, this.root))) return undefined;
		const { name } = r;
		const set = await this.repoSettings(name);
		if (!set.ok) return `Clone refused for ${name}: ${set.error}`;
		const dir = repoDir(set.settings, this.root);
		try {
			await cloneRepo(set.settings.url, dir);
		} catch (e) {
			return `Clone failed for ${name} (git clone ${set.settings.url} ${dir}): ${(e as Error).message}`;
		}
		this.#r.log(`repo ${name}: cloned ${set.settings.url} to ${dir}`);
		return undefined;
	}

	/**
	 * 「Create empty repo」 (FOX-182): the owner's signed settings, checked
	 * against this runner's devices, made into a new repo at their path
	 * (initRepo). Not for a name or path already listed: the page lists it
	 * at the hub only once this succeeded.
	 */
	async initRepo({ config }: RepoInit) {
		const b = config.body;
		const set = await checkRepoConfig({ ...b, config }, this.#r.keyOf);
		if (!set.ok) throw new Error(set.error);
		const s = set.settings;
		const taken = this.list.find((r) => r.name === s.name || r.path === s.path);
		if (taken)
			throw new Error(`repo ${taken.name} at ${taken.path} is already listed`);
		const dir = repoDir(s, this.root);
		await initRepo(s.name, s.url, dir);
		this.#r.log(`repo ${s.name}: created at ${dir}, pushed to ${s.url}`);
		return { name: s.name, dir };
	}

	/** The .md files of a listed repo's lore/ (FOX-305). */
	async lore({ repo }: RepoLore): Promise<RepoLoreFiles> {
		return { files: (await this.#openLore(repo)).files };
	}

	/** A listed repo's characters and what its art/gallery.json lists (FOX-354). */
	async gallery({ repo }: RepoGalleryRead): Promise<RepoGallery> {
		const files = await this.#openLore(repo);
		return fitting("The gallery", await files.gallery());
	}

	/** A file `openLore` lets a page read, or one piece of it; anything else is refused. */
	async readFile({
		repo,
		path,
		commit,
		part,
	}: RepoRead): Promise<RepoFile | RepoFilePart> {
		const read = async () => (await this.#openLore(repo, commit)).read(path);
		if (part === undefined) return fitting(path, await read());
		// Only at a given commit is the file the same for every piece.
		const key = commit && JSON.stringify([repo, commit, path]);
		const kept =
			key && part && repoByName(repo, this.list) && this.#inPieces?.key === key
				? this.#inPieces.json
				: undefined;
		const json = kept ?? JSON.stringify(await read());
		const pieces = Math.ceil(json.length / PIECE_CHARS);
		if (key && part + 1 < pieces) this.#inPieces = { key, json };
		else if (key && this.#inPieces?.key === key) this.#inPieces = undefined;
		return {
			piece: json.slice(part * PIECE_CHARS, (part + 1) * PIECE_CHARS),
			pieces,
		};
	}

	/** Its lore and gallery as fox-sync has them now, or at `commit`; cloned here first if need be. */
	#openLore(name: string, commit?: string): Promise<Lore> {
		const r = repoByName(name, this.list);
		if (!r) throw new Error("That repo is not on the repo list");
		const dir = repoDir(r, this.root);
		// The key other fetches in this checkout wait on (accept.ts).
		return oneAtATime(dir, async () => {
			const problem = await this.cloneProblem(name);
			if (problem) throw new Error(problem);
			return openLore(dir, commit);
		});
	}

	/**
	 * Repo `name`'s settings at the hub (FOX-128), checked against the
	 * owner's signature; `error` says why not, also when it could not be read.
	 */
	async repoSettings(
		name: string,
		patient = false,
	): Promise<
		RepoConfigCheck | { ok: false; reason: "error" | "missing"; error: string }
	> {
		try {
			const read = () =>
				this.#r.ticketCall(undefined, "runner", "repo", { name });
			const row = (await (patient ? this.#r.whenHub(read) : read())) as Repo;
			const set = await checkRepoConfig(row, this.#r.keyOf);
			if (!set.ok) return set;
			// Signed for this repo, at the path this runner uses for it: a hub
			// cannot hand out another repo's signed settings.
			const listed = repoByName(name, this.list);
			if (
				set.settings.name !== name ||
				(listed && set.settings.path !== listed.path)
			)
				return {
					ok: false,
					reason: "signature",
					error: `the signed settings of repo ${name} are for ${set.settings.name} at ${set.settings.path}, not this repo`,
				};
			return set;
		} catch (e) {
			const msg = (e as Error).message;
			return {
				ok: false,
				// The hub's answer for a name off its list (app.ts, op repo).
				reason: msg.includes(`no repo named ${name}`) ? "missing" : "error",
				error: `its settings could not be read (${msg})`,
			};
		}
	}

	/** Ticket repos off this runner's list it found it cannot have (ticketRepo). */
	readonly missing = new Map<string, string>();
	/** An off-list ticket repo is here: an absolute path that exists. */
	here = async (repo: string) =>
		isAbsolute(repo) && (await stat(repo).catch(() => undefined)) !== undefined;
}
