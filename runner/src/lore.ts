import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
	type GalleryCharacter,
	MAX_EVENT,
	MOTION_TYPE,
	type Motion,
	parseMotion,
	type RepoFile,
	type RepoGallery,
	sniffImage,
} from "@fox/shared";
import { type GalleryList, parseGallery } from "./gallery.ts";
import {
	checkedOut,
	commitOf,
	fetchSync,
	hasSyncRemote,
	SYNC_REMOTE,
} from "./sync.ts";
import { isAncestor } from "./worktree.ts";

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
const SETTING = /^art\/characters\/[^/]+\/setting\.md$/;
const PICTURE = /^art\/characters\/[^/]+\/reference\.webp$/;
const GALLERY = "art/gallery.json";

/** The regular files (no symlinks, no submodules) of `commit`: path → object id. */
async function filesOf(top: string, commit: string) {
	const out = await gitBytes(top, [
		"ls-tree",
		"-r",
		"-z",
		"--full-tree",
		commit,
	]);
	const files = new Map<string, string>();
	for (const line of out.toString().split("\0")) {
		const m = /^100\d+ blob ([0-9a-f]+)\t(.+)$/s.exec(line);
		if (m) files.set(m[2], m[1]);
	}
	return files;
}

export interface Lore {
	/** The .md files under lore/, sorted. */
	files: string[];
	/** Its characters and documents and what art/gallery.json lists. */
	gallery(): Promise<RepoGallery>;
	/**
	 * A .md file under lore/, a character's setting or reference picture,
	 * art/gallery.json, or a .md file, picture or motion that list names; throws
	 * on any other path.
	 */
	read(path: string): Promise<RepoFile>;
}

/**
 * The background knowledge and the gallery of the repo checked out at `top`
 * (FOX-305, FOX-354), as its base branch is on fox-sync now, or at `at`, a
 * commit of that branch. All of it is read from git objects, never from the
 * working tree, and a path is only ever looked up among the commit's regular
 * files, so no `..` or link leads anywhere else.
 */
export async function openLore(top: string, at?: string): Promise<Lore> {
	if (!(await hasSyncRemote(top)))
		throw new Error(`The runner's clone has no ${SYNC_REMOTE} remote`);
	const base = await checkedOut(top);
	if (!base)
		throw new Error("The runner's clone has no branch checked out to read");
	const ref = `refs/remotes/${SYNC_REMOTE}/${base}`;
	const published = async () =>
		at !== undefined &&
		(await commitOf(top, at)) === at &&
		(await isAncestor(top, at, ref));
	// A page reads many files of one commit: only the first has to fetch.
	if (!(await published())) {
		await fetchSync(top);
		if (at !== undefined && !(await published()))
			throw new Error(`Commit ${at} is not on ${SYNC_REMOTE}'s ${base}`);
	}
	const commit = at ?? (await commitOf(top, ref));
	if (!commit) throw new Error(`${SYNC_REMOTE} has no branch ${base}`);
	const files = await filesOf(top, commit);
	const bytes = (id: string) => gitBytes(top, ["cat-file", "blob", id]);

	const loreFiles = [...files.keys()].filter(isMarkdown).sort();

	async function galleryList(): Promise<GalleryList> {
		const list = files.get(GALLERY);
		return list
			? parseGallery(
					(await bytes(list)).toString(),
					new Set(characterIds(files)),
					files,
				)
			: { items: [], docs: [], problems: [] };
	}

	async function gallery(): Promise<RepoGallery> {
		const { docs, ...list } = await galleryList();
		const headings = new Map(
			await Promise.all(
				loreFiles.map(async (path) => {
					const text = (await bytes(files.get(path) as string)).toString();
					return [path, /^# +(.*\S)/m.exec(text)?.[1]] as const;
				}),
			),
		);
		const listed = new Set(docs.map((d) => d.path));
		return {
			commit,
			characters: charactersOf(files, headings),
			...list,
			docs: [
				...docs,
				...loreFiles
					.filter((path) => !listed.has(path))
					.map((path) => ({
						title: headings.get(path) ?? path.slice("lore/".length),
						path,
					})),
			],
		};
	}

	/** A file art/gallery.json lists; its content decides what it is, never its name alone. */
	async function listed(path: string): Promise<RepoFile> {
		const { items, docs } = await galleryList();
		const doc = docs.some((d) => d.path === path);
		if (!doc && !items.some((i) => i.path === path))
			throw new Error(
				`Not a readable file: only .md files under lore/, art/characters/<name>/setting.md and reference.webp, ${GALLERY} and what it lists on the base branch are`,
			);
		const id = files.get(path);
		if (!id) throw new Error(`No file ${path} on the base branch`);
		const data = await bytes(id);
		if (doc) return { text: data.toString() };
		return path.endsWith(".json")
			? motionAt(path, data)
			: { image: imageOf(path, data) };
	}

	/** The motion at `path` with its pieces, which are next to it. */
	async function motionAt(path: string, data: Buffer): Promise<RepoFile> {
		let motion: Motion;
		try {
			motion = parseMotion(data.toString());
		} catch {
			// The error quotes the file, which may be anything.
			throw new Error(`${path} is not motion data`);
		}
		const pictures = await Promise.all(
			Object.keys(motion.pictures).map(async (name) => {
				const piece = path.slice(0, path.lastIndexOf("/") + 1) + name;
				const id = files.get(piece);
				if (!id)
					throw new Error(
						`No file ${piece} on the base branch: ${path} needs it`,
					);
				return [name, imageOf(piece, await bytes(id))] as const;
			}),
		);
		return {
			motion: { mediaType: MOTION_TYPE, data: data.toString("base64") },
			pictures: Object.fromEntries(pictures),
		};
	}

	return {
		files: loreFiles,
		gallery,
		async read(path) {
			const id = files.get(path);
			if (id && (isMarkdown(path) || SETTING.test(path) || path === GALLERY))
				return {
					text: (await bytes(id)).toString(),
					...pictureOf(path, files),
				};
			if (id && PICTURE.test(path))
				return {
					image: {
						mediaType: "image/webp",
						data: (await bytes(id)).toString("base64"),
					},
				};
			return listed(path);
		},
	};
}

/** `answer`, unless the hub would drop it for its size and the page wait for nothing. */
export function fitting<T>(what: string, answer: T): T {
	const size = JSON.stringify(answer).length;
	if (size > MAX_EVENT)
		throw new Error(`${what} is too big to show (${size} characters)`);
	return answer;
}

function imageOf(path: string, data: Buffer) {
	const mediaType = sniffImage(data);
	if (!mediaType)
		throw new Error(`${path} is not a PNG, JPEG, GIF or WebP picture`);
	return { mediaType, data: data.toString("base64") };
}

/** Whoever has a file in lore/characters/ or a folder in art/characters/. */
function characterIds(files: ReadonlyMap<string, string>): string[] {
	const ids = new Set<string>();
	for (const path of files.keys()) {
		const m =
			/^lore\/characters\/([^/]+)\.md$/.exec(path) ??
			/^art\/characters\/([^/]+)\//.exec(path);
		if (m) ids.add(m[1]);
	}
	return [...ids].sort();
}

function charactersOf(
	files: ReadonlyMap<string, string>,
	headings: ReadonlyMap<string, string | undefined>,
): GalleryCharacter[] {
	return characterIds(files).map((id) => {
		const lore = `lore/characters/${id}.md`;
		const setting = `art/characters/${id}/setting.md`;
		const picture = `art/characters/${id}/reference.webp`;
		return {
			id,
			name: headings.get(lore) ?? id,
			...(files.has(lore) ? { lore } : {}),
			...(files.has(setting) ? { setting } : {}),
			...(files.has(picture) ? { picture } : {}),
		};
	});
}

/** The reference picture of the character `lore/characters/<name>.md` is about, if there is one. */
function pictureOf(path: string, files: ReadonlyMap<string, string>) {
	const name = /^lore\/characters\/([^/]+)\.md$/.exec(path)?.[1];
	const picture = `art/characters/${name}/reference.webp`;
	return name && files.has(picture) ? { picture } : {};
}
