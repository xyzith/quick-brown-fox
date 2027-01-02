/**
 * FOX-354: a repo with lore and a gallery (`art/gallery.json`) on its pushed
 * main branch, and pictures of flat colours to list in it.
 */
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pngOf } from "./png.mjs";
import {
	type RepoWorld,
	repoAdded,
	repoRunner,
	repoWorld,
} from "./repo-world.ts";

export const GALLERY_REPO = { name: "demo-app", path: "work/demo-app" };

type Rgb = [number, number, number];
type RepoFiles = Record<string, string | Buffer>;

async function writeAll(dir: string, files: RepoFiles) {
	for (const [file, data] of Object.entries(files)) {
		await mkdir(dirname(join(dir, file)), { recursive: true });
		await writeFile(join(dir, file), data);
	}
}

/** A world whose repo has `files` and symlinks (`links`: path → target) on its pushed main, with its runner online. */
export async function galleryWorld(
	files: RepoFiles,
	links: Record<string, string> = {},
	hub?: RepoWorld["hub"],
): Promise<RepoWorld> {
	const w = await repoWorld({
		hub,
		clone: [GALLERY_REPO.path],
		seed: async (work) => {
			await writeAll(work, files);
			for (const [at, to] of Object.entries(links)) {
				await mkdir(dirname(join(work, at)), { recursive: true });
				await symlink(to, join(work, at));
			}
		},
	});
	await repoAdded(w, { ...GALLERY_REPO, url: w.up });
	await repoRunner(w);
	return w;
}

export const galleryJson = (items: object[], docs?: object[]) =>
	JSON.stringify({ items, docs });

/** A PNG of one w×h cell per colour, side by side; one colour: a flat picture. */
export function cellsPng(colors: Rgb[], w: number, h: number): Buffer {
	const row = Buffer.from([
		0, // filter: none
		...colors.flatMap((c) => new Array<Rgb>(w).fill(c).flat()),
	]);
	return pngOf(w * colors.length, h, 2, Buffer.concat(new Array(h).fill(row)));
}
