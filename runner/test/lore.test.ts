import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { openLore } from "../src/lore.ts";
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
		"art/characters/a/setting.md": "no\n",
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
	for (const path of [
		"README.md",
		"lore",
		"lore/",
		"lore/notes.txt",
		"lore/local.md",
		"lore/../README.md",
		"lore//world.md",
		"./lore/world.md",
		"art/characters/a/setting.md",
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
	await assert.rejects(lore.read("lore/big.md"), /too big to show/);
});
