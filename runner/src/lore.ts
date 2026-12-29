import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { MAX_EVENT, type RepoFile } from "@fox/shared";
import {
	checkedOut,
	commitOf,
	fetchSync,
	hasSyncRemote,
	SYNC_REMOTE,
} from "./sync.ts";

const run = promisify(execFile);

/** A file's bytes as git has them, neither decoded nor trimmed. */
async function gitBytes(top: string, args: string[]): Promise<Buffer> {
	const { stdout } = await run("git", ["-C", top, ...args], {
		encoding: "buffer",
		maxBuffer: 50_000_000,
		timeout: 30_000,
	});
	return stdout;
}

const isMarkdown = (path: string) => /^lore\/.+\.md$/.test(path);
const PICTURE = /^art\/characters\/[^/]+\/reference\.webp$/;

/** The regular files (no symlinks, no submodules) of `commit` a page may read: path → object id. */
async function readable(top: string, commit: string) {
	const out = await gitBytes(top, [
		"ls-tree",
		"-r",
		"-z",
		"--full-tree",
		commit,
		"--",
		"lore/",
		"art/characters/",
	]);
	const files = new Map<string, string>();
	for (const line of out.toString().split("\0")) {
		const m = /^100\d+ blob ([0-9a-f]+)\t(.+)$/s.exec(line);
		if (m && (isMarkdown(m[2]) || PICTURE.test(m[2]))) files.set(m[2], m[1]);
	}
	return files;
}

export interface Lore {
	/** The .md files under lore/, sorted. */
	files: string[];
	/** One of them, or a character's reference picture; throws on any other path. */
	read(path: string): Promise<RepoFile>;
}

/**
 * The background knowledge of the repo checked out at `top` (FOX-305), as
 * its base branch is on fox-sync now. It is read from git objects, never
 * from the working tree, and a path is only ever looked up among the files
 * `readable` lists, so no `..` or link leads anywhere else.
 */
export async function openLore(top: string): Promise<Lore> {
	if (!(await hasSyncRemote(top)))
		throw new Error(`The runner's clone has no ${SYNC_REMOTE} remote`);
	const base = await checkedOut(top);
	if (!base)
		throw new Error("The runner's clone has no branch checked out to read");
	await fetchSync(top);
	const commit = await commitOf(top, `refs/remotes/${SYNC_REMOTE}/${base}`);
	if (!commit) throw new Error(`${SYNC_REMOTE} has no branch ${base}`);
	const files = await readable(top, commit);
	return {
		files: [...files.keys()].filter(isMarkdown).sort(),
		async read(path) {
			const id = files.get(path);
			if (!id)
				throw new Error(
					"Not a readable file: only .md files under lore/ and art/characters/<name>/reference.webp on the base branch are",
				);
			const data = await gitBytes(top, ["cat-file", "blob", id]);
			const file = isMarkdown(path)
				? { text: data.toString(), ...pictureOf(path, files) }
				: {
						image: { mediaType: "image/webp", data: data.toString("base64") },
					};
			// The hub would drop a bigger answer and the page wait for nothing.
			if (JSON.stringify(file).length > MAX_EVENT)
				throw new Error(`${path} is too big to show (${data.length} bytes)`);
			return file;
		},
	};
}

/** The reference picture of the character `lore/characters/<name>.md` is about, if there is one. */
function pictureOf(path: string, files: ReadonlyMap<string, string>) {
	const name = /^lore\/characters\/([^/]+)\.md$/.exec(path)?.[1];
	const picture = `art/characters/${name}/reference.webp`;
	return name && files.has(picture) ? { picture } : {};
}
