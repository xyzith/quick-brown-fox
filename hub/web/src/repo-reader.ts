import {
	type CommandBodies,
	ReadCutOff,
	type RepoFile,
	type RepoFilePart,
	type RepoGallery,
} from "../../../shared/src/index.ts";
import type { BrowserConn } from "./conn.ts";
import { READ_TIMEOUT_MS, runnerFor } from "./repos.ts";

/**
 * Reads a repo's pushed main branch through the first runner that can answer;
 * with none online it waits for one. Every read throws once `signal` is aborted.
 */
export class RepoReader {
	readonly #conn: BrowserConn;
	readonly #repo: string;
	readonly #signal?: AbortSignal;
	readonly #onwait?: (waiting: boolean) => void;

	constructor(
		conn: BrowserConn,
		repo: string,
		/** `onwait` is told before each request, and whenever no runner is there to ask. */
		opts: { signal?: AbortSignal; onwait?: (waiting: boolean) => void } = {},
	) {
		this.#conn = conn;
		this.#repo = repo;
		this.#signal = opts.signal;
		this.#onwait = opts.onwait;
	}

	gallery(): Promise<RepoGallery> {
		return this.#read<RepoGallery, "repo.gallery">("repo.gallery", {
			repo: this.#repo,
		});
	}

	/** In pieces: a sheet or a motion may be too big for one answer. */
	async file(path: string, commit: string | undefined): Promise<RepoFile> {
		let json = "";
		for (let part = 0, pieces = 1; part < pieces; part++) {
			const answer = await this.#read<RepoFilePart, "repo.read">("repo.read", {
				repo: this.#repo,
				path,
				commit,
				part,
			});
			json += answer.piece;
			pieces = answer.pieces;
		}
		return JSON.parse(json) as RepoFile;
	}

	async #read<T, K extends "repo.gallery" | "repo.read">(
		type: K,
		body: CommandBodies[K],
	): Promise<T> {
		for (;;) {
			this.#signal?.throwIfAborted();
			const runner = runnerFor(this.#conn, this.#repo);
			this.#onwait?.(!runner);
			if (!runner) {
				await this.#statusChange();
				continue;
			}
			try {
				const answer = await this.#conn.read<T, K>(
					type,
					body,
					runner,
					READ_TIMEOUT_MS,
				);
				this.#signal?.throwIfAborted();
				return answer;
			} catch (e) {
				// That runner went away: another one, or the wait for one.
				if (!(e instanceof ReadCutOff)) throw e;
			}
		}
	}

	#statusChange() {
		return new Promise<void>((go) => {
			const off = this.#conn.onStatus(() => {
				off();
				go();
			});
		});
	}
}
