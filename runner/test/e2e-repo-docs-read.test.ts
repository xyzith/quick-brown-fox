/**
 * FOX-413: which documents the runner answers a signed `repo.read {repo, path}`:
 * the .md files `docs` of art/gallery.json names, and nothing else it names.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import {
	GALLERY_REPO,
	galleryJson,
	galleryWorld,
} from "./fixtures/repo-gallery.ts";
import { repoDevice, repoSetup, repoTeardown } from "./fixtures/repo-world.ts";
import { waitFor } from "./fixtures/util.ts";

const SECRET = "SECRET-7431";
const GUIDE = "# Guide\n\nWrite **short** lines.\n";
const WORLD = "# World\n\nFoxes run here.\n";

before(async () => {
	await repoSetup("fox-e2e-repo-docs-read-");
});
afterEach(repoTeardown);

describe("reading a repo's listed documents (FOX-413)", () => {
	test("the runner answers a listed .md outside lore/, and refuses an unlisted .md, a listed file that is no .md, picture or motion, a listed link, and paths with .. or from the root, with none of the content [FOX-413 AC6]", async () => {
		const listedNoMd = ["docs/notes.txt", "src/main.ts", "docs/a.md.txt"];
		const listedElsewhere = [
			"docs/../AGENTS.md",
			"lore/../docs/unlisted.md",
			"../demo-app/AGENTS.md",
			"/AGENTS.md",
		];
		const secrets = [
			"AGENTS.md",
			"docs/unlisted.md",
			"docs/in-items.txt",
			"src/in-items.ts",
			...listedNoMd,
		];
		const entry = (path: string) => ({ title: path, path });
		const w = await galleryWorld(
			{
				...Object.fromEntries(secrets.map((p) => [p, `${SECRET} in here\n`])),
				"docs/a.md": GUIDE,
				"lore/world.md": WORLD,
				"art/gallery.json": galleryJson(
					["docs/in-items.txt", "src/in-items.ts"].map(entry),
					["docs/a.md", ...listedNoMd, "docs/link.md", ...listedElsewhere].map(
						entry,
					),
				),
			},
			{ "docs/link.md": "../AGENTS.md" },
		);
		const d = await repoDevice(w);
		await waitFor(() => d.isOnline("nova"), "the device sees the runner");
		const read = (path: string) =>
			d.command("repo.read", { repo: GALLERY_REPO.name, path }, 20_000, "nova");

		const lore = await read("lore/world.md");
		assert.equal(lore.ok, true, `lore/world.md: ${lore.error}`);
		assert.equal((lore.result as { text?: string }).text, WORLD);

		const encoded = Buffer.from(SECRET).toString("base64").slice(0, 12);
		for (const path of [
			...secrets,
			...listedElsewhere,
			"docs/link.md",
			"docs/../docs/unlisted.md",
			"lore/../AGENTS.md",
			"docs/a.md/../../AGENTS.md",
			join(w.home, GALLERY_REPO.path, "AGENTS.md"),
		]) {
			const a = await read(path);
			assert.equal(a.ok, false, `${path} is refused`);
			const said = JSON.stringify(a);
			assert.ok(!said.includes(SECRET), `${path}: no content in ${said}`);
			assert.ok(!said.includes(encoded), `${path}: no base64 in ${said}`);
		}

		const doc = await read("docs/a.md");
		assert.equal(doc.ok, true, `the listed docs/a.md: ${doc.error}`);
		assert.equal((doc.result as { text?: string }).text, GUIDE);
	});
});
