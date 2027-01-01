import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	type DeviceList,
	deviceListState,
	generateSigningKey,
	type SigningKey,
	signDeviceList,
} from "@fox/shared";
import { DeviceStore } from "../src/store.ts";
import { breakFile } from "./fixtures/util.ts";

const LONG_AGO = "2020-01-01T00:00:00.000Z";

describe("devices.json and the shared list", () => {
	let dir: string;
	let a: SigningKey;
	let b: SigningKey;
	let v1: DeviceList;
	let v2: DeviceList;
	let v3: DeviceList;
	const file = () => readFile(join(dir, "devices.json"), "utf8");
	const names = (s: DeviceStore) => s.list.map((d) => d.name).join();

	async function list(by: SigningKey, before: DeviceList | null, on: string) {
		const devices = [
			{ pub: a.pub, name: "A", pairedAt: LONG_AGO },
			{ pub: b.pub, name: "B", pairedAt: LONG_AGO },
		].filter((d) => on.includes(d.name));
		const s = before && (await deviceListState(before));
		return signDeviceList(by, {
			version: (s?.version ?? 0) + 1,
			prev: s?.digest ?? null,
			devices,
		});
	}

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "fox-devices-"));
		[a, b] = await Promise.all([generateSigningKey(), generateSigningKey()]);
		await writeFile(
			join(dir, "devices.json"),
			JSON.stringify([
				{ kid: a.kid, pub: a.pub, name: "A", pairedAt: LONG_AGO },
			]),
		);
		v1 = await list(a, null, "AB");
		v2 = await list(a, v1, "A");
		v3 = await list(a, v2, "AB");
	});
	afterEach(() => rm(dir, { recursive: true, force: true }));

	test("a file from before is read; a list replaces it, also after a restart", async () => {
		const s = await DeviceStore.open(dir);
		assert.equal(names(s), "A");
		await s.offer(v1);
		assert.ok(s.key(b.kid));
		await s.offer(v2);
		assert.equal(s.key(b.kid), undefined);
		const again = await DeviceStore.open(dir);
		assert.deepEqual(again.state, await deviceListState(v2));
		await again.offer(v1);
		assert.equal(again.key(b.kid), undefined);
	});

	test("a refused list leaves the file as it was", async () => {
		const s = await DeviceStore.open(dir);
		const before = await file();
		await s.offer(await list(b, null, "AB"));
		await s.offer({ ...v1, body: { ...v1.body, version: 7 } });
		assert.equal(await file(), before);
		assert.equal(s.key(b.kid), undefined);
	});

	test("settled waits for lists offered before it, so a removed device is not taken meanwhile", async () => {
		const s = await DeviceStore.open(dir);
		await s.offer(v1);
		void s.offer(v2);
		await s.settled();
		assert.equal(s.key(b.kid), undefined);
	});

	test("a new runner takes the list of the browser paired with it, not the hub's older one", async () => {
		await rm(join(dir, "devices.json"));
		const s = await DeviceStore.open(dir);
		await s.offer(v1);
		assert.equal(names(s), "");
		await s.add(a.pub, "A", v2);
		assert.equal(names(s), "A");
		assert.equal(s.state.version, 2);
	});

	test("a list offered before the pairing counts once the pairing makes it valid", async () => {
		await rm(join(dir, "devices.json"));
		const s = await DeviceStore.open(dir);
		await s.offer(v3);
		await s.add(a.pub, "A", v2);
		assert.equal(names(s), "A,B");
	});

	test("a device paired at the terminal stays beside the list and may sign the next one", async () => {
		const s = await DeviceStore.open(dir);
		await s.offer(v1);
		await s.offer(v2);
		await s.add(b.pub, "B again", v1);
		assert.equal(names(s), "A,B again");
		assert.equal(s.state.version, 2);
		await s.offer(await list(b, v2, "AB"));
		assert.equal(names(s), "A,B");
	});

	test("with no list yet it starts from the one a device paired here verified, and never again", async () => {
		const s = await DeviceStore.open(dir);
		const byB = await list(b, v1, "AB");
		await s.offer(v1);
		await s.offer(byB);
		assert.equal(s.state.version, 2);
		await s.start(v1);
		assert.equal(s.state.version, 2);

		await writeFile(
			join(dir, "devices.json"),
			JSON.stringify([
				{ kid: b.kid, pub: b.pub, name: "B", pairedAt: "2030-01-01" },
			]),
		);
		const late = await DeviceStore.open(dir);
		await late.offer(v1);
		await late.offer(v2);
		assert.equal(late.state.version, 0);
		await late.start(v1);
		assert.equal(names(late), "A");
		assert.equal(late.state.version, 2);
	});

	test("a list that cannot be written removes its devices at once, adds none, and is taken later", async () => {
		const s = await DeviceStore.open(dir);
		const path = join(dir, "devices.json");
		let repair = await breakFile(path);
		await assert.rejects(s.offer(v1));
		assert.equal(s.key(b.kid), undefined);
		await repair();
		await s.offer(v1);
		assert.ok(s.key(b.kid));

		repair = await breakFile(path);
		await assert.rejects(s.offer(v2));
		assert.equal(s.key(b.kid), undefined);
		assert.ok(s.key(a.kid));
		assert.deepEqual(
			s.accepted.devices.map((d) => d.name),
			["A"],
		);
		await assert.rejects(s.offer(v3));
		assert.equal(s.key(b.kid), undefined);
		await repair();
		await s.offer(v2);
		assert.ok(s.key(b.kid));
		const again = await DeviceStore.open(dir);
		assert.deepEqual(again.state, await deviceListState(v3));
	});
});
