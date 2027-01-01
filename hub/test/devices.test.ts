import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	type DeviceList,
	deviceListDigest,
	generateSigningKey,
	type ListedDevice,
	type SigningKey,
	signAuthorization,
	signDeviceList,
	signRepoConfig,
	signRunnerAuth,
	signWeeklyConfig,
} from "@fox/shared";
import { generateKeyPair, SignJWT } from "jose";
import { createApp } from "../src/app.ts";
import { DeviceListError, DeviceListStore } from "../src/devices.ts";
import { Relay } from "../src/relay.ts";
import { RepoStore } from "../src/repos.ts";
import { RunnerStore } from "../src/runners.ts";
import { TicketStore } from "../src/tickets.ts";
import { WeeklyStore } from "../src/weekly.ts";
import { FakePeer } from "./fixtures/relay.ts";

const a = await generateSigningKey();
const b = await generateSigningKey();
const device = (key: SigningKey, name: string): ListedDevice => ({
	pub: key.pub,
	name,
	pairedAt: "2026-01-01T00:00:00.000Z",
});
const v1 = await signDeviceList(a, {
	version: 1,
	prev: null,
	devices: [device(a, "A")],
});
const after1 = async (key: SigningKey, version: number, on: ListedDevice[]) =>
	signDeviceList(key, {
		version,
		prev: await deviceListDigest(v1.body),
		devices: on,
	});
const both = [device(a, "A"), device(b, "B")];

describe("DeviceListStore", () => {
	test("keeps every version; only a newer one signed by a listed device is added", async () => {
		const s = new DeviceListStore(":memory:");
		await s.add(v1);
		const v2 = await after1(a, 2, both);
		const status = (code: number) => (e: unknown) =>
			e instanceof DeviceListError && e.status === code;
		await s.add(v2);
		assert.deepEqual(s.lists(), [v1, v2]);
		await assert.rejects(s.add(v2), status(409));
		await assert.rejects(s.add({ ...v2, body: v1.body }), status(400));
		await assert.rejects(s.add({}), status(400));
		const stranger = await generateSigningKey();
		await assert.rejects(s.add(await after1(stranger, 3, both)), status(400));
		assert.deepEqual(s.lists(), [v1, v2]);
	});

	test("a list with a key nobody can use is refused, so the next one can be checked", async () => {
		const s = new DeviceListStore(":memory:");
		await s.add(v1);
		const broken = { ...device(b, "B"), pub: "not a key" };
		await assert.rejects(
			s.add(await after1(a, 2, [device(a, "A"), broken])),
			/unusable key/,
		);
		await s.add(await after1(a, 2, both));
	});

	test("a version far past the newest is refused, so none can block the next", async () => {
		const s = new DeviceListStore(":memory:");
		const tooHigh = /version is too high/;
		const first = await signDeviceList(a, { ...v1.body, version: 1001 });
		await assert.rejects(s.add(first), tooHigh);
		await s.add(v1);
		await assert.rejects(s.add(await after1(a, 1002, both)), tooHigh);
		await s.add(await after1(a, 2, both));
		assert.equal(s.lists().length, 2);
	});

	test("a join request waits until its device is on the list", async () => {
		const s = new DeviceListStore(":memory:");
		await s.add(v1);
		s.join({ pub: b.pub, name: "B" });
		s.join({ pub: b.pub, name: "B2" });
		s.join({ pub: "other", name: "C" });
		assert.deepEqual(s.joins(), [
			{ pub: b.pub, name: "B2" },
			{ pub: "other", name: "C" },
		]);
		await s.add(await after1(a, 2, both));
		assert.deepEqual(s.joins(), [{ pub: "other", name: "C" }]);
		assert.throws(() => s.join({ pub: "x" }), DeviceListError);
	});
});

describe("Relay: the shared device list", () => {
	test("a runner gets every version before it is paired, then each new one; browsers get a hint", async () => {
		const lists: DeviceList[] = [v1];
		const store = new RunnerStore(":memory:");
		const relay = new Relay({ store, deviceLists: () => lists });
		const key = await generateSigningKey();
		store.add(key.pub, "Lab", "lab");
		const page = new FakePeer();
		relay.browserConnected(page);
		const p = new FakePeer();
		relay.runnerConnected(p);
		await relay.runnerMessage(
			p,
			JSON.stringify({ t: "hello", runnerPub: key.pub, protocol: 1 }),
		);
		const nonce = p.take()[0]?.nonce as string;
		await relay.runnerMessage(
			p,
			JSON.stringify({ t: "auth", sig: await signRunnerAuth(key, nonce) }),
		);
		const seen = p.take();
		const at = seen.findIndex((f) => f.t === "devices");
		assert.deepEqual(seen[at], { t: "devices", list: v1 });
		assert.ok(at < seen.findIndex((f) => f.t === "auth.state"));
		const v2 = await after1(a, 2, both);
		relay.devicesChanged(v2);
		assert.deepEqual(p.take(), [{ t: "devices", list: v2 }]);
		assert.ok(page.take().some((f) => f.t === "devices"));
		relay.devicesChanged();
		assert.deepEqual(p.take(), []);
	});
});

describe("/admin/api/devices", () => {
	const TEAM = "https://example-team.cloudflareaccess.com";
	const OWNER = "owner@example.com";

	test("takes signed lists and join requests, and says what a device signed", async () => {
		const { publicKey, privateKey } = await generateKeyPair("RS256");
		const repos = new RepoStore(":memory:");
		const settings = (name: string) => ({
			name,
			url: "git@example.invalid:o/r.git",
			path: `work/${name}`,
			deploy: "",
		});
		repos.add(await signRepoConfig(a, settings("mine")));
		repos.add(await signRepoConfig(b, settings("other-repo")));
		const tickets = new TicketStore(":memory:", undefined, repos);
		const approved = async (key: SigningKey) => {
			const t = tickets.create(
				{ title: "T", repo: "mine", story: "s", acceptance: ["a"] },
				"user",
			);
			tickets.setStatusByUser(
				t.id,
				"ready",
				undefined,
				await signAuthorization(key, t),
			);
			return t.id;
		};
		await approved(a);
		const byB = await approved(b);
		const weekly = new WeeklyStore(":memory:");
		weekly.save(
			await signWeeklyConfig(b, {
				runner: "lab",
				day: 0,
				time: "03:00",
				repos: ["mine"],
			}),
		);
		const made = createApp({
			config: {
				issuer: TEAM,
				aud: { hub: "aud-hub", admin: "aud-admin" },
				owners: [OWNER],
			},
			accessKey: publicKey,
			tickets,
			repos,
			weekly,
		});
		const jwt = await new SignJWT({ email: OWNER })
			.setProtectedHeader({ alg: "RS256" })
			.setIssuer(TEAM)
			.setAudience("aud-admin")
			.setIssuedAt()
			.setExpirationTime("10m")
			.sign(privateKey);
		const call = async (method: string, path = "", body?: unknown, fox = "1") =>
			made.app.request(`/admin/api/devices${path}`, {
				method,
				headers: { "Cf-Access-Jwt-Assertion": jwt, "X-Fox": fox },
				...(body !== undefined && { body: JSON.stringify(body) }),
			});
		try {
			assert.equal((await call("POST", "", { list: v1 }, "")).status, 403);
			assert.equal((await call("POST", "", { list: v1 })).status, 200);
			assert.equal((await call("POST", "", { list: v1 })).status, 409);
			const ask = { pub: b.pub, name: "B" };
			assert.equal((await call("POST", "/joins", ask)).status, 200);
			assert.deepEqual(await (await call("GET")).json(), {
				lists: [v1],
				joins: [ask],
			});
			assert.deepEqual(await (await call("GET", `/${b.kid}/signed`)).json(), {
				repos: ["other-repo"],
				weekly: true,
				tickets: [{ id: byB, title: "T", status: "ready" }],
			});
		} finally {
			made.close();
			tickets.close();
			repos.close();
		}
	});
});
