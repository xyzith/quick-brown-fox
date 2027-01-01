import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import {
	CLOCK_SKEW_MS,
	type DeviceList,
	type DeviceListState,
	deviceListState,
	followDeviceLists,
	generateSigningKey,
	isDeviceList,
	joinCode,
	type ListedDevice,
	parseHubToRunnerFrame,
	type SigningKey,
	signDeviceList,
} from "../src/index.ts";

const LONG_AGO = "2020-01-01T00:00:00.000Z";

interface Browser {
	key: SigningKey;
	device: ListedDevice;
}

async function browser(name: string): Promise<Browser> {
	const key = await generateSigningKey();
	return { key, device: { pub: key.pub, name, pairedAt: LONG_AGO } };
}

function next(
	by: Browser,
	from: DeviceListState,
	devices: Browser[],
	version = from.version + 1,
): Promise<DeviceList> {
	return signDeviceList(by.key, {
		version,
		prev: from.digest,
		devices: devices.map((d) => d.device),
	});
}

describe("shared device list", () => {
	let a: Browser;
	let b: Browser;
	let c: Browser;
	let v1: DeviceList;
	let s1: DeviceListState;
	const none = (...known: Browser[]): DeviceListState => ({
		version: 0,
		digest: null,
		devices: known.map((d) => d.device),
	});

	before(async () => {
		[a, b, c] = await Promise.all(["A", "B", "C"].map(browser));
		v1 = await next(a, none(a), [a]);
		s1 = await deviceListState(v1);
	});

	const follow = async (s: DeviceListState, ...offered: DeviceList[]) =>
		(await followDeviceLists(s, offered)).state;

	test("versions are followed one by one, in any order offered", async () => {
		const v2 = await next(a, s1, [a, b]);
		const v3 = await next(b, await deviceListState(v2), [a, b, c]);
		const s = await followDeviceLists(s1, [v3, v2, v1]);
		assert.deepEqual(s.state, await deviceListState(v3));
		assert.deepEqual(s.adopted, [v2, v3]);
		assert.equal(await follow(s1, v3), s1, "its signer is not known yet");
	});

	test("a removed device cannot sign, nor come back with an older list", async () => {
		const v2 = await next(a, s1, [a, b]);
		const s2 = await deviceListState(v2);
		const v3 = await next(a, s2, [a]);
		const s3 = await deviceListState(v3);
		assert.equal(await follow(s3, v1, v2), s3);
		assert.equal(await follow(s3, await next(b, s3, [a, b])), s3);
		const fork = await next(b, s2, [b, c], 9);
		assert.equal(await follow(s3, fork), s3, "it replaces another version");
	});

	test("an unknown signer or a change after signing is not taken", async () => {
		assert.equal(await follow(s1, await next(b, s1, [a, b])), s1);
		const v2 = await next(a, s1, [a]);
		const changed = {
			...v2,
			body: { ...v2.body, devices: [a.device, b.device] },
		};
		assert.equal(await follow(s1, changed), s1);
		const bad = await signDeviceList(a.key, {
			version: 2,
			prev: s1.digest,
			devices: [a.device, { ...b.device, pub: "AAAA" }],
		});
		assert.equal(await follow(s1, bad), s1, "a key nobody can use");
	});

	test("with no list yet, only one signed since its signer was paired", async () => {
		assert.deepEqual(await follow(none(a), v1), s1);
		const pairedAfter = (ms: number) => {
			const pairedAt = new Date(v1.ts + ms).toISOString();
			return none({ ...a, device: { ...a.device, pairedAt } });
		};
		const s = pairedAfter(CLOCK_SKEW_MS + 1);
		assert.equal(await follow(s, v1), s);
		assert.deepEqual(
			await follow(pairedAfter(CLOCK_SKEW_MS), v1),
			s1,
			"two machines' clocks may differ",
		);
	});

	test("isDeviceList and the hub frame take only the exact shape", async () => {
		assert.ok(isDeviceList(v1));
		assert.deepEqual(
			parseHubToRunnerFrame(JSON.stringify({ t: "devices", list: v1 })),
			{
				t: "devices",
				list: v1,
			},
		);
		for (const body of [
			{ ...v1.body, version: 0 },
			{ ...v1.body, prev: 1 },
			{ ...v1.body, more: 1 },
			{ ...v1.body, devices: [] },
			{ ...v1.body, devices: [a.device, a.device] },
			{ ...v1.body, devices: [{ ...a.device, name: "" }] },
		])
			assert.ok(!isDeviceList({ ...v1, body }), JSON.stringify(body));
	});

	test("the join code is 16 characters and covers the key, the name and the list", async () => {
		const ask = { pub: b.key.pub, name: "B" };
		const code = await joinCode(ask, "digest");
		assert.match(code, /^[A-Z2-7]{16}$/);
		assert.equal(await joinCode({ ...ask }, "digest"), code);
		for (const other of [
			await joinCode({ ...ask, pub: c.key.pub }, "digest"),
			await joinCode({ ...ask, name: "C" }, "digest"),
			await joinCode(ask, "other"),
		])
			assert.notEqual(other, code);
	});
});
