/**
 * FOX-354: what the runner answers a signed `repo.read {repo, path}` beyond
 * lore/ and reference.webp (FOX-305): a character's setting.md and the
 * pictures `art/gallery.json` lists, and never a file that is no picture and
 * no motion data, listed or not.
 */
import assert from "node:assert/strict";
import { afterEach, before, describe, test } from "node:test";
import {
	cellsPng,
	GALLERY_REPO,
	galleryJson,
	galleryWorld,
} from "./fixtures/repo-gallery.ts";
import { repoDevice, repoSetup, repoTeardown } from "./fixtures/repo-world.ts";
import { waitFor } from "./fixtures/util.ts";

const SECRET = "SECRET-7431";
const SETTING = "# Looks\n\nWears a **green** coat.\n";
const LISTED = cellsPng([[200, 30, 30]], 40, 30);
const UNLISTED = cellsPng([[30, 30, 200]], 40, 30);

before(async () => {
	await repoSetup("fox-e2e-repo-gallery-read-");
});
afterEach(repoTeardown);

describe("reading a repo's gallery (FOX-354)", () => {
	test("the runner answers a character's setting.md and a listed picture, and refuses a path outside, an unlisted picture and a listed file that is no picture and no motion data, with none of the content [FOX-354 AC6]", async () => {
		const secrets = {
			"AGENTS.md": `${SECRET}\n`,
			"art/notes.webp": `${SECRET} as a picture\n`,
			"art/notes.json": `${SECRET} as motion data\n`,
			"art/config.json": JSON.stringify({ [SECRET]: SECRET }),
			"art/wave/piece.png": `${SECRET} as a piece\n`,
		};
		const listed = [
			"art/forest.png",
			"AGENTS.md",
			"art/notes.webp",
			"art/notes.json",
			"art/config.json",
			"art/link.png",
			"art/wave/wave.json",
		];
		const w = await galleryWorld(
			{
				...secrets,
				"art/characters/ash/setting.md": SETTING,
				"art/forest.png": LISTED,
				"art/draft.png": UNLISTED,
				// Its piece is a secret with a picture's name.
				"art/wave/wave.json": JSON.stringify({
					width: 40,
					height: 30,
					pictures: { "piece.png": {} },
					frames: { rest: [{ picture: "piece.png" }] },
					keys: [{ frame: "rest", ms: 500 }],
				}),
				"art/gallery.json": galleryJson(
					listed.map((path) => ({ title: path, path })),
				),
			},
			{
				"art/link.png": "../AGENTS.md",
				"art/characters/birch/setting.md": "../../../AGENTS.md",
			},
		);
		const d = await repoDevice(w);
		await waitFor(() => d.isOnline("nova"), "the device sees the runner");
		const read = (path: string) =>
			d.command("repo.read", { repo: GALLERY_REPO.name, path }, 20_000, "nova");

		// The same request for what is allowed works, so a refusal means the path.
		const md = await read("art/characters/ash/setting.md");
		assert.equal(md.ok, true, `setting.md: ${md.error}`);
		assert.equal((md.result as { text?: string }).text, SETTING);
		const pic = await read("art/forest.png");
		assert.equal(pic.ok, true, `a listed picture: ${pic.error}`);
		assert.deepEqual((pic.result as { image?: unknown }).image, {
			mediaType: "image/png",
			data: LISTED.toString("base64"),
		});

		// As text, or as the start of the file in base64.
		const content = [
			SECRET,
			...[...Object.values(secrets), UNLISTED].map((c) =>
				Buffer.from(c).subarray(0, 60).toString("base64").slice(0, -4),
			),
		];
		for (const path of [
			...Object.keys(secrets),
			"art/../AGENTS.md",
			"art/characters/ash/../../../AGENTS.md",
			"/AGENTS.md",
			"art/draft.png",
			"art/link.png",
			"art/characters/birch/setting.md",
		]) {
			const a = await read(path);
			assert.equal(a.ok, false, `${path} is refused`);
			const said = JSON.stringify(a);
			for (const c of content)
				assert.ok(!said.includes(c), `${path}: no content in ${said}`);
		}
	});
});
