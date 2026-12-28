import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
	type MigrationRecord,
	migrateRunner,
	type RunnerMigration,
	type RunnerMigrationContext,
} from "../src/migrate.ts";

const dirs: string[] = [];
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true }))));

async function ctx() {
	const dir = await mkdtemp(join(tmpdir(), "fox-migrate-"));
	dirs.push(dir);
	const logs: string[] = [];
	const c: RunnerMigrationContext = {
		paths: { configDir: join(dir, "config"), stateDir: dir },
		home: dir,
		log: (m) => logs.push(m),
	};
	return { c, logs, file: join(dir, "migrations.json") };
}
const records = async (file: string): Promise<MigrationRecord[]> =>
	JSON.parse(await readFile(file, "utf8"));

test("runs pending migrations in order and records each; done ones are skipped", async () => {
	const { c, file } = await ctx();
	const seen: string[] = [];
	const m = (id: string): RunnerMigration => ({
		id,
		run: async (x) => {
			seen.push(`${id}:${x.home === c.home}`);
		},
	});
	assert.equal(await migrateRunner([m("0001-a"), m("0002-b")], c), undefined);
	assert.deepEqual(seen, ["0001-a:true", "0002-b:true"]);
	assert.deepEqual(
		(await records(file)).map((r) => r.id),
		["0001-a", "0002-b"],
	);
	assert.equal((await stat(file)).mode & 0o777, 0o600);
	await migrateRunner([m("0001-a"), m("0002-b"), m("0003-c")], c);
	assert.deepEqual(seen, ["0001-a:true", "0002-b:true", "0003-c:true"]);
});

test("a migration that throws: logged, unrecorded, the rest wait; tried again next time", async () => {
	const { c, logs, file } = await ctx();
	let broken = true;
	let ran = 0;
	const list: RunnerMigration[] = [
		{
			id: "0001-x",
			run: () => {
				if (broken) throw new Error("bad config");
			},
		},
		{ id: "0002-y", run: () => void ran++ },
	];
	assert.equal(await migrateRunner(list, c), "0001-x");
	assert.ok(logs.some((l) => l === "migration 0001-x failed: bad config"));
	assert.equal(ran, 0);
	await assert.rejects(readFile(file));
	broken = false;
	assert.equal(await migrateRunner(list, c), undefined);
	assert.equal(ran, 1);
	assert.deepEqual(
		(await records(file)).map((r) => r.id),
		["0001-x", "0002-y"],
	);
});
