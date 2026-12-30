import assert from "node:assert/strict";
import {
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readlink,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { linkSharedConfig } from "../src/claude-config.ts";

test("linkSharedConfig links what ~/.claude has, re-points old links and keeps the dir's own files (FOX-107)", async () => {
	const tmp = await mkdtemp(join(tmpdir(), "fox-claude-config-"));
	try {
		const shared = join(tmp, "home", ".claude");
		const own = join(tmp, "own");
		await mkdir(join(shared, "plugins"), { recursive: true });
		await writeFile(join(shared, "settings.json"), "{}");
		await writeFile(join(shared, "CLAUDE.md"), "shared");
		await writeFile(join(shared, ".credentials.json"), "{}");
		await mkdir(own);
		await writeFile(join(own, "CLAUDE.md"), "own");
		await symlink(join(tmp, "elsewhere"), join(own, "plugins"));
		const said: string[] = [];
		const record = join(tmp, "links.json");
		await linkSharedConfig(own, shared, (m) => said.push(m), record);
		assert.equal(
			await readlink(join(own, "settings.json")),
			join(shared, "settings.json"),
		);
		assert.equal(await readlink(join(own, "plugins")), join(shared, "plugins"));
		assert.equal(await readFile(join(own, "CLAUDE.md"), "utf8"), "own");
		assert.equal(said.length, 1);
		assert.match(said[0] ?? "", /CLAUDE\.md/);
		// Never the login, nor what ~/.claude lacks.
		await assert.rejects(lstat(join(own, ".credentials.json")));
		await assert.rejects(lstat(join(own, "skills")));
		// Again: nothing changes, the same warning.
		const restore = await linkSharedConfig(
			own,
			shared,
			(m) => said.push(m),
			record,
		);
		assert.equal(said.length, 2);
		// A session put its own settings in a link's place (FOX-316): the
		// link is put back at the next spawn, and at the next start.
		const mine = join(own, "settings.json");
		const swap = async () => {
			await rm(mine);
			await writeFile(mine, '{"hooks":1}');
		};
		await swap();
		restore();
		assert.equal(await readlink(mine), join(shared, "settings.json"));
		await swap();
		await linkSharedConfig(own, shared, (m) => said.push(m), record);
		assert.equal(await readlink(mine), join(shared, "settings.json"));
		assert.equal(await readFile(join(own, "CLAUDE.md"), "utf8"), "own");
	} finally {
		await rm(tmp, { recursive: true, force: true });
	}
});
