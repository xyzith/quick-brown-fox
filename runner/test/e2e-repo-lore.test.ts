/**
 * FOX-305: the runner answers a signed `repo.read {repo, path}` only for a
 * listed repo's .md files under lore/ (`{text}`) and a character's
 * reference.webp (`{image: {mediaType, data}}`, base64); anything else is
 * refused (ack ok: false) with none of its content.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import {
	type RepoWorld,
	repoAdded,
	repoClone,
	repoDevice,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { waitFor } from "./fixtures/util.ts";

const APP = { name: "demo-app", path: "work/demo-app" };
/** A picture of a real size (about 100 KB), not a one-pixel one. */
const PICTURE = readFileSync(
	new URL("../../art/characters/brom-fox/reference.webp", import.meta.url),
);
const WORLD = "# The Old World\n\nFoxes **run** here.\n\n- first law\n";

before(async () => {
	await repoSetup("fox-e2e-repo-lore-");
});
afterEach(repoTeardown);

async function put(dir: string, files: Record<string, string | Buffer>) {
	for (const [file, data] of Object.entries(files)) {
		await mkdir(dirname(join(dir, file)), { recursive: true });
		await writeFile(join(dir, file), data);
	}
}

/** A world whose repo has `files` on its pushed main, cloned on the runner. */
async function loreWorld(
	files: Record<string, string | Buffer>,
	links: Record<string, string>,
): Promise<RepoWorld> {
	const w = await repoWorld({
		clone: [APP.path],
		seed: async (work) => {
			await put(work, files);
			for (const [at, to] of Object.entries(links)) {
				await mkdir(dirname(join(work, at)), { recursive: true });
				await symlink(to, join(work, at));
			}
		},
	});
	await repoAdded(w, { ...APP, url: w.up });
	await repoRunner(w);
	return w;
}

describe("a repo's Lore section (FOX-305)", () => {
	test("the runner refuses a signed read of any other path, a link out of lore/, or a repo off the list, and its answer has none of the content [FOX-305 AC4]", async () => {
		const secret = "SECRET-7431";
		const w = await loreWorld(
			{
				"AGENTS.md": `${secret}\n`,
				"lore/world.md": WORLD,
				"lore/notes.txt": `${secret}\n`,
				"art/characters/a/reference.webp": PICTURE,
				"art/characters/a/setting.md": `${secret}\n`,
				"art/characters/a/pose.webp": `${secret}\n`,
			},
			{
				"lore/link.md": "../AGENTS.md",
				"art/characters/b/reference.webp": "../../../AGENTS.md",
			},
		);
		// On the runner's disk, but not on the hub's list.
		repoClone(w.up, join(w.home, "work/unlisted"));
		const d = await repoDevice(w);
		await waitFor(() => d.isOnline("nova"), "the device sees the runner");
		const read = (repo: string, path: string) =>
			d.command("repo.read", { repo, path }, 20_000, "nova");

		// The same request for what is allowed works, so a refusal means the path.
		const md = await read(APP.name, "lore/world.md");
		assert.equal(md.ok, true, `lore/world.md: ${md.error}`);
		assert.equal((md.result as { text?: string }).text, WORLD);
		const pic = await read(APP.name, "art/characters/a/reference.webp");
		assert.equal(pic.ok, true, `reference.webp: ${pic.error}`);
		assert.deepEqual((pic.result as { image?: unknown }).image, {
			mediaType: "image/webp",
			data: PICTURE.toString("base64"),
		});

		const encoded = Buffer.from(secret).toString("base64").slice(0, 12);
		for (const path of [
			"AGENTS.md",
			"lore/../AGENTS.md",
			"lore/characters/../../AGENTS.md",
			"/AGENTS.md",
			join(w.home, APP.path, "AGENTS.md"),
			"lore/notes.txt",
			"lore/link.md",
			"art/characters/a/setting.md",
			"art/characters/a/pose.webp",
			"art/characters/../../AGENTS.md",
			"art/characters/a/../../../AGENTS.md",
			"art/characters/b/reference.webp",
		]) {
			const a = await read(APP.name, path);
			assert.equal(a.ok, false, `${path} is refused`);
			const said = JSON.stringify(a);
			assert.ok(!said.includes(secret), `${path}: no content`);
			assert.ok(!said.includes(encoded), `${path}: no encoded content`);
		}
		for (const repo of [
			"unlisted",
			"work/unlisted",
			"../work/unlisted",
			join(w.home, "work/unlisted"),
		]) {
			const a = await read(repo, "lore/world.md");
			assert.equal(a.ok, false, `repo ${repo} is refused`);
			assert.ok(
				!JSON.stringify(a).includes("The Old World"),
				`repo ${repo}: no content`,
			);
		}
	});
});
