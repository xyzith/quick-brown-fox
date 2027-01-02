import assert from "node:assert/strict";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { IdSetFile, SettingsStore, UsedAuths } from "../src/store.ts";

const dirs: string[] = [];
const dir = async () => {
	const d = await mkdtemp(join(tmpdir(), "fox-store-"));
	dirs.push(d);
	return join(d, "state");
};
after(async () => {
	for (const d of dirs) await rm(d, { recursive: true, force: true });
});

describe("runner state", () => {
	test("session id sets (closed planners, close when idle): persisted 0600 across restarts, a bad file reads as empty (#32)", async () => {
		const d = await dir();
		const open = () => IdSetFile.open(d, "closed-planners.json");
		const c = await open();
		assert.deepEqual(c.ids, []);
		await Promise.all([c.add("p1"), c.add("p2"), c.add("p1")]);
		await c.delete("p2");
		assert.deepEqual(c.ids, ["p1"]);
		assert.equal(
			(await stat(join(d, "closed-planners.json"))).mode & 0o777,
			0o600,
		);
		assert.deepEqual((await open()).ids, ["p1"]);
		await c.delete("p1");
		assert.deepEqual((await open()).ids, []);
		await writeFile(join(d, "closed-planners.json"), '{"a":1}');
		assert.deepEqual((await open()).ids, []);
		await writeFile(join(d, "closed-planners.json"), '["x",3]');
		assert.deepEqual((await open()).ids, ["x"]);
		// A failed write does not stop the next one.
		const r = await open();
		await rm(d, { recursive: true });
		await assert.rejects(r.add("y"));
		await mkdir(d, { recursive: true });
		await r.add("z");
		assert.deepEqual((await open()).ids, ["x", "y", "z"]);
	});

	test("used authorization ids: once only, persisted 0600 across restarts", async () => {
		const d = await dir();
		const u = await UsedAuths.open(d);
		assert.equal(u.has("a1"), false);
		assert.equal(await u.use("a1", 4, "start"), true);
		assert.equal(await u.use("a1", 4, "start"), false);
		assert.equal(u.has("a1"), true);
		const path = join(d, "used-auths.json");
		assert.equal((await stat(path)).mode & 0o777, 0o600);
		assert.equal(JSON.parse(await readFile(path, "utf8")).a1.ticket, 4);
		const again = await UsedAuths.open(d);
		assert.equal(again.has("a1"), true);
		assert.equal(await again.use("a1", 4, "start"), false);
		assert.equal(await again.use("a2", 4, "start"), true);
	});

	test("auto-start defaults on, persists 0600", async () => {
		const d = await dir();
		const s = await SettingsStore.open(d);
		assert.equal(s.value.autoStart, true);
		await s.set({ autoStart: false });
		assert.equal((await stat(join(d, "settings.json"))).mode & 0o777, 0o600);
		assert.equal((await SettingsStore.open(d)).value.autoStart, false);
		await s.set({ autoStart: true });
		assert.equal((await SettingsStore.open(d)).value.autoStart, true);
	});

	test("retention days: 30 until set, kept across restarts, a bad value reads as 30 (FOX-108)", async () => {
		const d = await dir();
		const s = await SettingsStore.open(d);
		assert.equal(s.value.retentionDays, 30);
		await s.set({ retentionDays: 0 });
		const again = await SettingsStore.open(d);
		assert.equal(again.value.retentionDays, 0);
		assert.equal(again.value.autoStart, true);
		await writeFile(
			join(d, "settings.json"),
			JSON.stringify({ autoStart: false, retentionDays: "x" }),
		);
		const bad = await SettingsStore.open(d);
		assert.deepEqual(bad.value, { autoStart: false, retentionDays: 30 });
	});

	test("a shutdown being prepared is kept across restarts until cleared; overlapping sets are all kept (FOX-262)", async () => {
		const d = await dir();
		const s = await SettingsStore.open(d);
		const shutdown = { bootId: "b1", sessions: ["s1"] };
		await Promise.all([
			s.set({ autoStart: false, shutdown }),
			s.set({ goOn: ["s2"] }),
		]);
		const kept = {
			autoStart: false,
			retentionDays: 30,
			shutdown,
			goOn: ["s2"],
		};
		assert.deepEqual((await SettingsStore.open(d)).value, kept);
		await s.set({ autoStart: true, shutdown: undefined, goOn: undefined });
		const plain = { autoStart: true, retentionDays: 30 };
		assert.deepEqual((await SettingsStore.open(d)).value, plain);
		await writeFile(
			join(d, "settings.json"),
			JSON.stringify({ shutdown: { bootId: "b1", sessions: [1] }, goOn: "s" }),
		);
		assert.deepEqual((await SettingsStore.open(d)).value, plain);
	});

	test("a pause for an update is kept across restarts until cleared, with the auto-start from before; a malformed one is dropped (FOX-416)", async () => {
		const d = await dir();
		const s = await SettingsStore.open(d);
		const update = { autoStart: true, sessions: ["s1"] };
		await s.set({ autoStart: false, update, goOnUpdated: ["s2"] });
		assert.deepEqual((await SettingsStore.open(d)).value, {
			autoStart: false,
			retentionDays: 30,
			update,
			goOnUpdated: ["s2"],
		});
		await s.set({ autoStart: true, update: undefined, goOnUpdated: undefined });
		const plain = { autoStart: true, retentionDays: 30 };
		assert.deepEqual((await SettingsStore.open(d)).value, plain);
		await writeFile(
			join(d, "settings.json"),
			JSON.stringify({ update: { sessions: ["s1"] }, goOnUpdated: [1] }),
		);
		assert.deepEqual((await SettingsStore.open(d)).value, plain);
	});
});
