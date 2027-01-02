import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fitting, openLore } from "../src/lore.ts";
import { pngOf } from "./fixtures/png.mjs";
import { git, gitRepo } from "./fixtures/util.ts";

let tmp: string;
let up: string;
let local: string;
async function commit(files: Record<string, string | Buffer>) {
	for (const [file, data] of Object.entries(files)) {
		await mkdir(dirname(join(up, file)), { recursive: true });
		await writeFile(join(up, file), data);
	}
	git(up, "add", ".");
	git(up, "commit", "-qm", "c");
}
const PICTURE = Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0xff, 0xfe, 10]);

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-lore-"));
	up = join(tmp, "up");
	local = join(tmp, "local");
	gitRepo(up, { "README.md": "x\n" });
	git(tmp, "clone", "-q", "-o", "fox-sync", up, local);
});
after(() => rm(tmp, { recursive: true, force: true }));

test("a repo without lore/ has no files, and that is no error", async () => {
	assert.deepEqual((await openLore(local)).files, []);
});

test("reads what fox-sync's base has now, byte for byte, whatever the working tree holds", async () => {
	await commit({
		"lore/world.md": "\n# 世界\n\n",
		"lore/characters/a.md": "# A\n",
		"lore/characters/b.md": "# B\n",
		"lore/notes.txt": "no\n",
		"art/characters/a/reference.webp": PICTURE,
		"art/characters/a/setting.md": "# Looks\n",
		"art/characters/a/old/reference.webp": PICTURE,
	});
	await mkdir(join(local, "lore"));
	await writeFile(join(local, "lore/local.md"), "no\n");
	const lore = await openLore(local);
	assert.deepEqual(lore.files, [
		"lore/characters/a.md",
		"lore/characters/b.md",
		"lore/world.md",
	]);
	assert.deepEqual(await lore.read("lore/world.md"), { text: "\n# 世界\n\n" });
	const picture = "art/characters/a/reference.webp";
	assert.deepEqual(await lore.read("lore/characters/a.md"), {
		text: "# A\n",
		picture,
	});
	assert.deepEqual(await lore.read("lore/characters/b.md"), { text: "# B\n" });
	assert.deepEqual(await lore.read(picture), {
		image: { mediaType: "image/webp", data: PICTURE.toString("base64") },
	});
	assert.deepEqual(await lore.read("art/characters/a/setting.md"), {
		text: "# Looks\n",
	});
	for (const path of [
		"README.md",
		"lore",
		"lore/",
		"lore/notes.txt",
		"lore/local.md",
		"lore/../README.md",
		"lore//world.md",
		"./lore/world.md",
		"art/characters/a/old/reference.webp",
	])
		await assert.rejects(lore.read(path), /Not a readable file/, path);
});

test("a symlink is neither listed nor read", async () => {
	await symlink("../README.md", join(up, "lore/link.md"));
	await commit({});
	const lore = await openLore(local);
	assert.ok(!lore.files.includes("lore/link.md"));
	await assert.rejects(lore.read("lore/link.md"), /Not a readable file/);
});

test("a file too big for one answer is refused with the reason", async () => {
	await commit({ "lore/big.md": "x".repeat(900_001) });
	const lore = await openLore(local);
	const big = await lore.read("lore/big.md");
	assert.throws(() => fitting("lore/big.md", big), /big.md is too big to show/);
});

const PNG = pngOf(1, 1, 2, Buffer.from([0, 9, 9, 9]));
const png = { mediaType: "image/png", data: PNG.toString("base64") };
const WAVE = JSON.stringify({
	width: 1,
	height: 1,
	pictures: { "arm.png": {} },
	frames: { rest: [{ picture: "arm.png" }] },
	keys: [{ frame: "rest", ms: 500 }],
});

test("the gallery has everyone of lore/characters/ and art/characters/, and the list", async () => {
	await commit({
		"lore/characters/a.md": "Intro\n\n# Ash Vale\n",
		"lore/characters/b.md": "No heading\n",
		"art/characters/c/setting.md": "# Looks\n",
		"art/hill.png": PNG,
		"art/gallery.json": JSON.stringify({
			items: [{ title: "Hill", path: "art/hill.png" }],
			docs: [
				{ title: "Read me", path: "README.md", group: "Start" },
				{ title: "World", path: "lore/world.md" },
				{ title: "Link", path: "lore/link.md" },
			],
		}),
	});
	const { commit: at, ...gallery } = await (await openLore(local)).gallery();
	assert.equal(at, git(up, "rev-parse", "HEAD").trim());
	assert.deepEqual(gallery, {
		characters: [
			{
				id: "a",
				name: "Ash Vale",
				lore: "lore/characters/a.md",
				setting: "art/characters/a/setting.md",
				picture: "art/characters/a/reference.webp",
			},
			{ id: "b", name: "b", lore: "lore/characters/b.md" },
			{ id: "c", name: "c", setting: "art/characters/c/setting.md" },
		],
		items: [{ title: "Hill", path: "art/hill.png" }],
		docs: [
			{ title: "Read me", path: "README.md", group: "Start" },
			{ title: "World", path: "lore/world.md" },
			{ title: "big.md", path: "lore/big.md" },
			{ title: "Ash Vale", path: "lore/characters/a.md" },
			{ title: "characters/b.md", path: "lore/characters/b.md" },
		],
		problems: [
			"doc 3 (Link) names lore/link.md, which is not a file on the main branch",
		],
	});
});

test("a listed .md is read wherever it is; a .ts listed as a doc is not", async () => {
	await commit({
		"src/a.ts": "SECRET\n",
		"art/gallery.json": JSON.stringify({
			docs: ["README.md", "src/a.ts"].map((path) => ({ title: "T", path })),
		}),
	});
	const lore = await openLore(local);
	assert.deepEqual(await lore.read("README.md"), { text: "x\n" });
	await assert.rejects(lore.read("src/a.ts"), /^Error: Not a readable file/);
});

test("of the listed files only pictures and motions are read, a motion with its pieces", async () => {
	const secret = "SECRET-1";
	await commit({
		"art/wave/wave.json": WAVE,
		"art/wave/arm.png": PNG,
		"art/bad/wave.json": WAVE,
		"art/bad/arm.png": secret,
		"art/lone/wave.json": WAVE,
		"art/notes.png": secret,
		"art/config.json": JSON.stringify({ [secret]: secret }),
		"art/gallery.json": JSON.stringify({
			items: [
				"art/hill.png",
				"art/wave/wave.json",
				"art/bad/wave.json",
				"art/lone/wave.json",
				"art/notes.png",
				"art/config.json",
				"art/gone.png",
				"README.md",
				"art/../README.md",
			].map((path) => ({ title: "T", path })),
		}),
	});
	const lore = await openLore(local);
	assert.deepEqual(await lore.read("art/hill.png"), { image: png });
	assert.deepEqual(await lore.read("art/wave/wave.json"), {
		motion: {
			mediaType: "application/json",
			data: Buffer.from(WAVE).toString("base64"),
		},
		pictures: { "arm.png": png },
	});
	for (const [path, why] of [
		["art/wave/arm.png", /^Not a readable file/],
		["art/bad/wave.json", /^art\/bad\/arm.png is not a PNG/],
		["art/lone/wave.json", /^No file art\/lone\/arm.png /],
		["art/notes.png", /^art\/notes.png is not a PNG/],
		["art/config.json", /^art\/config.json is not motion data$/],
		["art/gone.png", /^No file art\/gone.png /],
		["README.md", /^README.md is not a PNG/],
		["art/../README.md", /^No file /],
	] as const)
		await assert.rejects(lore.read(path), (e: Error) => {
			assert.match(e.message, why);
			assert.ok(!e.message.includes(secret));
			return true;
		});
});

test("a commit named is read as it was, and only one of the base branch", async () => {
	const old = git(up, "rev-parse", "HEAD").trim();
	await commit({ "lore/world.md": "new\n" });
	assert.deepEqual(await (await openLore(local, old)).read("lore/world.md"), {
		text: "\n# 世界\n\n",
	});
	const now = git(up, "rev-parse", "HEAD").trim();
	assert.deepEqual(await (await openLore(local, now)).read("lore/world.md"), {
		text: "new\n",
	});
	git(up, "switch", "-qc", "side");
	await commit({ "lore/world.md": "side\n" });
	const side = git(up, "rev-parse", "HEAD").trim();
	git(up, "switch", "-q", "-");
	for (const at of [side, "0".repeat(40)])
		await assert.rejects(openLore(local, at), /is not on fox-sync's/);
});
