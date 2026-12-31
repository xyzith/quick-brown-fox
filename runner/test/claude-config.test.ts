import assert from "node:assert/strict";
import {
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	rename,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { shareConfig } from "../src/claude-config.ts";

test("shareConfig copies what ~/.claude has, replaces links and keeps the dir's own files (FOX-107, FOX-316)", async () => {
	const tmp = await mkdtemp(join(tmpdir(), "fox-claude-config-"));
	try {
		const shared = join(tmp, "home", ".claude");
		const own = join(tmp, "own");
		const text = (...p: string[]) => readFile(join(own, ...p), "utf8");
		await mkdir(join(shared, "plugins", "cache"), { recursive: true });
		await mkdir(join(shared, "skills", "one"), { recursive: true });
		await writeFile(join(shared, "plugins", "list.json"), "1");
		await writeFile(join(shared, "settings.json"), "{}");
		await writeFile(join(shared, "CLAUDE.md"), "shared");
		await writeFile(join(shared, ".credentials.json"), "{}");
		await mkdir(join(own, "skills", "mine"), { recursive: true });
		await writeFile(join(own, "CLAUDE.md"), "own");
		// As a runner from before made them.
		await symlink(join(shared, "plugins"), join(own, "plugins"));
		await symlink(join(shared, "settings.json"), join(own, "settings.json"));
		const said: string[] = [];
		const start = () =>
			shareConfig(own, shared, (m) => said.push(m), join(tmp, "copies.json"));
		const again = await start();
		for (const e of await readdir(own))
			assert.ok(!(await lstat(join(own, e))).isSymbolicLink(), e);
		assert.equal(await text("settings.json"), "{}");
		assert.equal(await text("plugins", "list.json"), "1");
		assert.equal(
			await readlink(join(own, "plugins", "cache")),
			join(shared, "plugins", "cache"),
		);
		assert.deepEqual(await readdir(join(own, "skills")), ["mine", "one"]);
		assert.equal(await text("CLAUDE.md"), "own");
		assert.equal(said.length, 1);
		assert.match(said[0] ?? "", /CLAUDE\.md/);
		await assert.rejects(lstat(join(own, ".credentials.json")));
		assert.equal(await readFile(join(shared, "settings.json"), "utf8"), "{}");

		// ~/.claude changed: seen at the next run, in the same file (a rename
		// would take the mount off it in the sandboxes that run).
		const { ino } = await stat(join(own, "settings.json"));
		await writeFile(join(shared, "settings.json"), '{"model":"a"}');
		await rename(join(shared, "skills", "one"), join(shared, "skills", "two"));
		await writeFile(join(own, "plugins", "list.json"), "changed here");
		again();
		assert.equal(await text("settings.json"), '{"model":"a"}');
		assert.equal((await stat(join(own, "settings.json"))).ino, ino);
		assert.deepEqual(await readdir(join(own, "skills")), ["mine", "two"]);
		assert.equal(await text("plugins", "list.json"), "1");
		assert.equal(said.length, 1, "the same warning once");

		// Changed in a chat of this account: saved, then the shared one again,
		// also after a restart.
		await writeFile(join(own, "settings.json"), "mine");
		await start();
		assert.equal(await text("settings.json"), '{"model":"a"}');
		const aside = (await readdir(own)).filter((e) => e.includes(".replaced-"));
		assert.equal(aside.length, 1);
		assert.equal(await text(aside[0] ?? ""), "mine");
		assert.equal(await text("CLAUDE.md"), "own");
	} finally {
		await rm(tmp, { recursive: true, force: true });
	}
});
