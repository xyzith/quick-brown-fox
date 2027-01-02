import type { RepoFile } from "../../../shared/src/index.ts";
import type { BrowserConn } from "./conn.ts";
import "./keyword.ts";
import {
	type CardReads,
	Dictionary,
	GLOSSARY,
	type Keyword,
	repoKeywords,
	termKeywords,
} from "./keywords.ts";
import { markKeywords } from "./mark-keywords.ts";
import { type Block, parseMarkdown } from "./markdown.ts";
import { itemView } from "./repo-picture.ts";
import { RepoReader } from "./repo-reader.ts";
import type { ListedRepo } from "./repos.ts";
import type { Term } from "./term-list.ts";

/** Marks keywords in texts that already show; a repo that cannot be read leaves them unmarked, silently. */
export class KeywordStore {
	repos: readonly ListedRepo[] = [];
	readonly #conn: BrowserConn;
	readonly #read = new Map<string, Promise<Dictionary>>();

	constructor(conn: BrowserConn) {
		this.#conn = conn;
	}

	async mark(roots: readonly Node[], repo: string) {
		if (!roots.length) return;
		markKeywords(roots, await this.#dictionary(repo));
	}

	/** Marks a report with its `own` terms and every repo's keywords, its own first. */
	markReport(roots: readonly Node[], own: Term[]) {
		const lists: (readonly Keyword[])[] = [termKeywords(own)];
		const mark = () => markKeywords(roots, new Dictionary(lists.flat()));
		mark();
		this.repos.forEach(async ({ name }, i) => {
			const { keywords } = await this.#dictionary(name);
			if (!keywords.length) return;
			lists[i + 1] = keywords;
			mark();
		});
	}

	#dictionary(repo: string): Promise<Dictionary> {
		const known = this.#read.get(repo);
		if (known) return known;
		const read = readKeywords(new RepoReader(this.#conn, repo))
			.catch(() => {
				this.#read.delete(repo);
				return [];
			})
			.then((k) => new Dictionary(k));
		this.#read.set(repo, read);
		return read;
	}
}

async function readKeywords(reader: RepoReader): Promise<Keyword[]> {
	const gallery = await reader.gallery();
	const files = new Map<string, Promise<RepoFile>>();
	const file = (path: string) => {
		const known = files.get(path);
		if (known) return known;
		const read = reader.file(path, gallery.commit);
		files.set(path, read);
		read.catch(() => files.delete(path));
		return read;
	};
	const text = async (path: string): Promise<Block[]> => {
		const f = await file(path);
		return parseMarkdown("text" in f ? f.text : "");
	};
	const reads: CardReads = {
		text,
		picture: async (item) => itemView(item, await file(item.path), false),
	};
	const listed = gallery.docs.some((d) => d.path === GLOSSARY);
	return repoKeywords(gallery, listed ? await text(GLOSSARY) : [], reads);
}
